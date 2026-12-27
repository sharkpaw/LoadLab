// Test servers: pairing, runs on one and on several of them, lost connections, revoking. Starts the agents itself as
// locked-down containers next to a running stack that has the target of docker-compose.demo.yml:
//   BASE_URL=http://localhost:8080 TARGET_URL=http://target:8080 ADMIN_PASSWORD=… \
//   AGENT_IMAGE=loadlab-worker AGENT_NETWORK=loadlab_default API_CONTAINER=loadlab-loadlab-1 bun test/e2e/test-servers.ts
import { TARGET, EMAIL, PASSWORD, ok, call, assert, asKey, waitRun } from './client';

const image = process.env.AGENT_IMAGE!;
const network = process.env.AGENT_NETWORK!;
const api = process.env.API_CONTAINER!;
const inside = process.env.AGENT_SERVER_URL ?? 'http://loadlab:8080';
const ENDED = ['completed', 'failed', 'stopped', 'canceled'];
const host = new URL(TARGET).hostname;
const suffix = Date.now().toString(36);

const only = process.env.ONLY;
const step = async (name: string, fn: () => Promise<void>) => {
  if (only && !name.includes(only)) return;
  await fn();
  console.log(`✓ ${name}`);
};
function docker(...args: string[]) {
  const r = Bun.spawnSync(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode) throw new Error(`docker ${args.slice(0, 3).join(' ')}: ${r.stderr}`);
  return r.stdout.toString().trim();
}
const containers: string[] = [];
const servers: string[] = [];

/** The command of the "Add test server" page, plus the private host of the test target. */
function startAgent(name: string, code: string, env: Record<string, string> = { PRIVATE_HOSTS: host }) {
  const container = `loadlab-e2e-${name}-${suffix}`;
  containers.push(container);
  const all = { LOADLAB_URL: inside, LOADLAB_ALLOW_HTTP: 'true', LOADLAB_PAIRING_CODE: code, ...env };
  docker(
    'run', '-d', '--name', container, '--network', network, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp:mode=1777,size=512m',
    '-v', `${container}:/data`, ...Object.entries(all).flatMap(([k, v]) => ['-e', `${k}=${v}`]), image, 'bun', 'src/agent.ts',
  );
  return container;
}
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, sec = 40): Promise<T> {
  for (const end = Date.now() + sec * 1000; Date.now() < end; await Bun.sleep(500)) {
    const r = await fn().catch(() => null);
    if (r) return r;
  }
  throw new Error(`timed out: ${what}`);
}
const get = (id: string) => ok('GET', `/api/test-servers/${id}`);
const isFree = (id: string) => until('test server is free', async () => (await get(id)).status === 'idle');
async function add(name: string, more: object = {}, env?: Record<string, string>) {
  const s = await ok('POST', '/api/test-servers', { name: `${name} ${suffix}`, ...more });
  servers.push(s.id);
  const container = startAgent(name, s.code, env);
  await isFree(s.id);
  return { ...s, container };
}

await ok('POST', '/api/auth/sign-in/email', { email: EMAIL, password: PASSWORD });
const site = await ok('POST', '/api/sites', { name: `Test servers ${suffix}`, baseUrl: TARGET });
const put = (body: object) => ok('PUT', `/api/sites/${site.id}`, body);
const workflow = (url: string, more: object = {}) => ok('POST', '/api/workflows', { siteId: site.id, name: `Flow ${url}`, status: 'active', definition: { steps: [{ type: 'request', name: 'Open', url, ...more }] } });
const flow = await workflow('/record');
const stats = async (query = '') => JSON.parse((await ok('POST', `/api/sites/${site.id}/probe`, { path: `/stats${query}` })).jsonPreview);
const plan = (runOn: object, profile: object = { kind: 'constant_vus', vus: 4, duration: 8 }, workflowId = flow.id, options: object = {}) =>
  ok('POST', '/api/plans', { siteId: site.id, name: 'Plan', config: { flows: [{ workflowId }], profile, options: { runOn, ...options } } });
const start = (p: { id: string }) => ok('POST', `/api/plans/${p.id}/start`);
const metrics = (id: string) => ok<any[]>('GET', `/api/runs/${id}/metrics`);
const sum = (points: any[]) => points.reduce((a, p) => a + p.rps, 0);
async function run(p: { id: string }) {
  await stats('?reset');
  const done = await waitRun((await start(p)).id, ENDED);
  return { ...done, seen: await stats() };
}

let a: any;
let b: any;
let failed = false;
try {
  a = await add('alpha', { kind: 'computer', location: 'Desk', labels: ['near'] });
  b = await add('beta', { location: 'Rack', labels: ['near', 'far'] });

  await step('a pairing code works once and the key opens nothing else', async () => {
    const pair = (code: string) => call('POST', '/api/agent/pair', { code });
    const s = await ok('POST', '/api/test-servers', { name: `Code ${suffix}` });
    assert((await pair('WRON-GCOD-EWRO-NGCO')).status === 401, 'wrong code');
    const { status, data } = await pair(s.code.toLowerCase());
    assert(status === 200 && /^lla_/.test((data as any).key), `pair: ${status}`);
    assert((await pair(s.code)).status === 401, 'second use');
    const bearer = (data as any).key.split('.').slice(0, 2).join('.');
    assert((await asKey(bearer, 'GET', '/api/sites')).status === 401, 'REST API');
    const key = await ok('POST', '/api/tokens', { name: 'e2e', scope: 'manage' });
    assert((await asKey(key.token, 'POST', '/api/test-servers', { name: 'x' })).status === 403, 'only admins add test servers');
    assert((await asKey(key.token, 'POST', '/api/agent/poll', {})).status === 401, 'an API key is no test server key');
    await ok('DELETE', `/api/tokens/${key.id}`);
    await ok('DELETE', `/api/test-servers/${s.id}`);
    const all = JSON.stringify(await ok('GET', '/api/test-servers'));
    assert(!/lla_|keyHash|pairHash/.test(all), 'secrets in the list');
  });

  await step('a test runs on one test server and is counted there completely', async () => {
    const r = await run(await plan({ testServers: [a.id] }));
    assert(r.status === 'completed', `${r.status} ${r.error}`);
    console.log(`  ${r.summary.requests} requests counted, ${r.seen.total} arrived, connecting took ${r.summary.network?.connectMs} ms`);
    assert(r.summary.requests === r.seen.total && r.seen.total > 100, 'requests');
    assert(sum(await metrics(r.id)) === r.summary.requests, 'the seconds add up');
    assert(r.summary.origin.length === 1 && r.summary.origin[0].id === a.id && r.summary.origin[0].location === 'Desk', JSON.stringify(r.summary.origin));
    assert(r.summary.workers[0].cores > 0 && r.summary.network.connectMs > 0, 'generator and network');
  });

  await step('two test servers and LoadLab share a test', async () => {
    const r = await run(await plan({ loadlab: true, testServers: [a.id, b.id] }, { kind: 'constant_rate', rate: 30, duration: 10 }));
    assert(r.status === 'completed', `${r.status} ${r.error}`);
    console.log(`  ${r.summary.workers.map((w: any) => `${w.workerId}: ${w.requests}`).join(', ')}`);
    assert(r.summary.requests === r.seen.total && Math.abs(r.seen.total - 300) <= 3, `requests ${r.summary.requests} ${r.seen.total}`);
    assert(r.summary.workers.length === 3 && r.summary.workers.every((w: any) => Math.abs(w.requests - 100) <= 2), 'equal shares');
    assert(sum(await metrics(r.id)) === r.summary.requests, 'the seconds add up');
    assert(r.summary.origin.map((o: any) => o.kind).join() === 'loadlab,computer,server', JSON.stringify(r.summary.origin));
  });

  await step('a label takes any free test server, and two tests run at the same time', async () => {
    const p = await plan({ label: 'near' });
    const runs = [await start(p), await start(p)];
    const done = await Promise.all(runs.map((r) => waitRun(r.id, ENDED)));
    assert(done.every((r) => r.status === 'completed'), done.map((r) => r.error).join());
    assert(new Set(done.map((r) => r.summary.origin[0].id)).size === 2, 'both were used');
    assert(Date.parse(done[1].startedAt) < Date.parse(done[0].finishedAt), 'at the same time');
    const none = await call('POST', `/api/plans/${(await plan({ label: 'far', count: 2 })).id}/start`);
    assert(none.status === 409 && /only 1 can take it/.test((none.data as any).error), JSON.stringify(none));
  });

  await step('a host that the owner has not approved is refused, and so is a private address', async () => {
    const start409 = async (p: { id: string }) => {
      const r = await call('POST', `/api/plans/${p.id}/start`);
      return r.status === 409 ? String((r.data as any).error) : `${r.status}`;
    };
    await put({ allowedHosts: ['cdn.example.com'] });
    const why = await start409(await plan({ testServers: [a.id] }));
    assert(/has not approved these hosts: cdn.example.com/.test(why), why);
    await put({ allowedHosts: [] });
    // approved by name, but not as a private address
    const c = await add('gamma', {}, { ALLOWED_HOSTS: host });
    const r = await run(await plan({ testServers: [c.id] }));
    console.log(`  ${r.error}`);
    assert(r.status === 'failed' && /private network/.test(r.error) && r.seen.total === 0, `${r.status} ${r.error} ${r.seen.total}`);
  });

  await step('a name that leads into the private network is blocked when the connection opens', async () => {
    // Docker also knows its containers as <name>.<network>, so only k6 can find out where this one leads
    const d = await add('delta', {}, { PRIVATE_HOSTS: host, ALLOWED_HOSTS: `*.${network}` });
    await put({ allowedHosts: [`*.${network}`] });
    const wf = await ok('POST', '/api/workflows', {
      siteId: site.id, name: 'Inside', status: 'active',
      definition: { steps: [{ type: 'request', name: 'Open', url: '/record' }, { type: 'request', name: 'Inside', url: `http://loadlab.${network}:8080/api/health`, abortOnFail: false }] },
    });
    const r = await run(await plan({ testServers: [d.id] }, { kind: 'constant_vus', vus: 1, duration: 3 }, wf.id));
    const [open, blocked] = ['Open', 'Inside'].map((name) => r.summary.steps.find((s: any) => s.step === name));
    assert(open.count > 0 && open.fails === 0 && blocked.fails === blocked.count, JSON.stringify([open, blocked]));
    assert(/blacklisted range/.test(r.logs), 'the log says why');
    // LoadLab's own worker is in that network on purpose
    const own = await run(await plan({ loadlab: true }, { kind: 'constant_vus', vus: 1, duration: 3 }, wf.id));
    assert(own.summary.errorRate === 0, `own worker ${own.summary.errorRate}`);
    await put({ allowedHosts: [] });
  });

  await step('the safety limits of a site hold on test servers', async () => {
    await put({ safety: { maxRate: 6 } });
    const r = await run(await plan({ testServers: [a.id, b.id] }, { kind: 'constant_vus', vus: 10, duration: 10 }));
    console.log(`  ${r.seen.total} requests, at most ${r.seen.peakPerSecond}/s`);
    // two shares of 3/s; each may send its first request right away
    assert(r.status === 'completed' && r.seen.total >= 40 && r.seen.total <= 6 * 15 + 2 && r.seen.peakPerSecond <= 2 * 6 + 2, `${r.status} ${r.error} ${JSON.stringify(r.seen)}`);
    await put({ safety: { stopErrorRate: 0.1 } });
    const broken = await run(await plan({ testServers: [a.id] }, { kind: 'constant_vus', vus: 2, duration: 120 }, (await workflow('/broken')).id));
    assert(broken.status === 'stopped' && broken.stopReason.startsWith('Safety limit: error rate'), `${broken.status} ${broken.stopReason}`);
    await put({ safety: {} });
  });

  await step('a user stops a test on a test server', async () => {
    const r = await start(await plan({ testServers: [a.id] }, { kind: 'constant_vus', vus: 2, duration: 300 }));
    await waitRun(r.id, ['running']);
    await Bun.sleep(4000);
    const at = Date.now();
    await ok('POST', `/api/runs/${r.id}/stop`);
    const done = await waitRun(r.id, ENDED);
    assert(done.status === 'stopped' && done.summary.requests > 0 && Date.now() - at < 20_000, `${done.status} ${done.error}`);
    await isFree(a.id);
  });

  await step('a short loss of the connection costs nothing', async () => {
    await stats('?reset');
    const r = await start(await plan({ loadlab: true, testServers: [a.id] }, { kind: 'constant_rate', rate: 20, duration: 45 }));
    await waitRun(r.id, ['running']);
    await Bun.sleep(6000);
    docker('pause', api);
    await Bun.sleep(25_000);
    docker('unpause', api);
    const done = await waitRun(r.id, ENDED);
    const seen = await stats();
    const points = await metrics(r.id);
    console.log(`  ${done.summary.requests} counted, ${seen.total} arrived, ${sum(points)} in ${points.length} seconds`);
    assert(done.status === 'completed' && !done.summary.warnings.some((w: string) => /results/.test(w)), `${done.status} ${done.error} ${done.summary.warnings}`);
    assert(done.summary.requests === seen.total && sum(points) === seen.total, 'nothing missing, nothing twice');
    // the seconds without a connection have the load of both places
    assert(points.slice(10, 28).every((p) => p.rps >= 12), `filled in later: ${points.slice(5, 35).map((p) => p.rps).join(' ')}`);
  });

  await step('after a long loss the test ends on both sides and keeps what was measured', async () => {
    await isFree(a.id);
    const r = await start(await plan({ testServers: [a.id] }, { kind: 'constant_rate', rate: 10, duration: 600 }));
    await waitRun(r.id, ['running']);
    await Bun.sleep(12_000);
    docker('pause', api);
    await Bun.sleep(72_000);
    // it has stopped although nobody could tell it to
    assert(!docker('top', a.container).includes('k6'), 'k6 still runs');
    await Bun.sleep(20_000);
    docker('unpause', api);
    const done = await waitRun(r.id, ENDED);
    console.log(`  ${done.status}: ${done.error}; ${done.summary?.requests} requests`);
    assert(done.status === 'failed' && /lost its connection|could not be reached/.test(done.error) && done.summary.requests >= 60, `${done.status} ${done.error}`);
    await isFree(a.id);
  });

  await step('a test server that restarts has lost its test', async () => {
    const r = await start(await plan({ testServers: [b.id] }, { kind: 'constant_vus', vus: 2, duration: 300 }));
    await waitRun(r.id, ['running']);
    await Bun.sleep(3000);
    docker('kill', b.container);
    docker('start', b.container);
    const done = await waitRun(r.id, ENDED, 60);
    assert(done.status === 'failed' && /was restarted during the test/.test(done.error), `${done.status} ${done.error}`);
    // the key was kept, so it is back without a new code
    await isFree(b.id);
  });

  await step('revoking a test server ends its test at once', async () => {
    const r = await start(await plan({ testServers: [b.id] }, { kind: 'constant_vus', vus: 2, duration: 300 }));
    await waitRun(r.id, ['running']);
    await Bun.sleep(3000);
    await ok('DELETE', `/api/test-servers/${b.id}`);
    await Bun.sleep(3000);
    const before = (await stats()).total;
    await Bun.sleep(3000);
    assert((await stats()).total === before, 'requests still arrive');
    const done = await waitRun(r.id, ENDED, 30);
    assert(done.status === 'failed' && /was removed/.test(done.error), `${done.status} ${done.error}`);
    assert(/no longer accepts this machine/.test(docker('logs', b.container)), 'the machine says why');
  });

  await step('runs from different places are not taken for a regression', async () => {
    const [here, there] = [await run(await plan({ loadlab: true })), await run(await plan({ testServers: [a.id] }))];
    const cmp = await ok('GET', `/api/runs/compare?a=${here.id}&b=${there.id}`);
    assert(cmp.warnings.some((w: string) => /different places/.test(w)), JSON.stringify(cmp.warnings));
    const gate = await call('POST', `/api/runs/${there.id}/gate`, { baselineId: here.id });
    assert(gate.status === 409 && /different places/.test((gate.data as any).error), JSON.stringify(gate));
    const same = await ok('GET', `/api/runs/compare?a=${there.id}&b=${(await run(await plan({ testServers: [a.id] }))).id}`);
    // on a busy machine there can be a warning about the load generator, but none about the place
    assert(!same.warnings.some((w: string) => /different places/.test(w)), JSON.stringify(same.warnings));
  });
} catch (err) {
  failed = true;
  console.error(`✗ ${(err as Error).message}`);
  for (const c of containers) console.error(`--- ${c}\n${Bun.spawnSync(['docker', 'logs', '--tail', '15', c]).stdout}`);
} finally {
  Bun.spawnSync(['docker', 'unpause', api]);
  for (const c of containers) {
    Bun.spawnSync(['docker', 'rm', '-f', c]);
    Bun.spawnSync(['docker', 'volume', 'rm', c]);
  }
  for (const id of servers) await call('DELETE', `/api/test-servers/${id}`);
  for (const r of await ok<any[]>('GET', `/api/runs?siteId=${site.id}&status=active`)) await call('POST', `/api/runs/${r.id}/stop`, { force: true });
  await Bun.sleep(3000);
  await call('DELETE', `/api/sites/${site.id}`);
}
process.exit(failed ? 1 : 0);
