// Safety limits of a site, measured at the tested server. Needs two workers and the target of docker-compose.demo.yml:
//   BASE_URL=http://localhost:8080 TARGET_URL=http://target:8080 ADMIN_PASSWORD=… bun test/e2e/safety.ts
import { TARGET, EMAIL, PASSWORD, ok, call, assert, asKey, begin, onlineWorkers, waitRun } from './client';

await ok('POST', '/api/auth/sign-in/email', { email: EMAIL, password: PASSWORD });
const step = async (name: string, fn: () => Promise<void>) => {
  await fn();
  console.log(`✓ ${name}`);
};
const ENDED = ['completed', 'failed', 'stopped', 'canceled'];
const newSite = (name: string, body: object) => ok('POST', '/api/sites', { name: `${name} ${Date.now()}`, baseUrl: TARGET, ...body });
const site = await newSite('Production', { production: true });
const free = await newSite('Staging', {});
const put = (body: object) => ok('PUT', `/api/sites/${site.id}`, body);
const workflow = (siteId: string, steps: object[], more: object = {}) => ok('POST', '/api/workflows', { siteId, name: 'Flow', status: 'active', definition: { steps, ...more } });
const plan = (siteId: string, workflowId: string, profile: object, options: object = {}, more: object = {}) =>
  call('POST', '/api/plans', { siteId, name: 'Plan', config: { flows: [{ workflowId }], profile, options }, ...more });
const stats = async (query = '') => (await ok('POST', `/api/sites/${free.id}/probe`, { path: `/stats${query}` })).jsonPreview;
const read = [{ type: 'request', name: 'Open', url: '/record' }];
const flow = await workflow(site.id, read);

async function run(steps: object[], profile: object, options: object = {}) {
  const wf = await workflow(site.id, steps);
  const p = await plan(site.id, wf.id, profile, options);
  assert(p.status === 200, `plan: ${JSON.stringify(p.data)}`);
  await stats('?reset');
  const r = await ok('POST', `/api/plans/${p.data.id}/start`);
  const done = await waitRun(r.id, ENDED);
  return { ...done, seen: JSON.parse(await stats()) };
}

await step('only "manage" changes the limits, and defaults apply to production', async () => {
  assert(site.limits.maxRate === 10 && site.limits.safeMethodsOnly === true && free.limits.maxRate === null, 'defaults');
  const key = await ok('POST', '/api/tokens', { name: 'e2e', scope: 'run' });
  assert((await asKey(key.token, 'PUT', `/api/sites/${site.id}`, { production: false })).status === 403, 'run key');
  assert((await asKey(key.token, 'GET', `/api/sites/${site.id}`)).data.limits.maxRate === 10, 'run key sees the limits');
  // a plan over the limit is refused for every caller, and so is starting one that was saved before
  assert((await plan(site.id, flow.id, { kind: 'constant_vus', vus: 11, duration: 10 })).status === 400, 'too many users');
  const old = (await plan(site.id, flow.id, { kind: 'constant_vus', vus: 8, duration: 10 })).data;
  await put({ safety: { maxVus: 5 } });
  assert((await asKey(key.token, 'POST', `/api/plans/${old.id}/start`)).status === 400, 'saved plan over a new limit');
  await put({ safety: {} });
  await ok('DELETE', `/api/tokens/${key.id}`);
});

await step('the request rate holds on one and on two workers, redirects included', async () => {
  await put({ safety: { maxRate: 6 } });
  for (const [workers, url] of [[1, '/record'], [2, '/record'], [1, '/moved']] as const) {
    const r = await run([{ type: 'request', name: 'Open', url }], { kind: 'constant_vus', vus: 10, duration: 10 }, { workers });
    console.log(`  ${workers} worker(s) ${url}: ${r.seen.total} requests, at most ${r.seen.peakPerSecond}/s`);
    assert(r.status === 'completed' && r.summary.errorRate === 0, `${r.status} ${r.error} ${r.summary?.errorRate}`);
    // Each worker may send its first request right away. After the 10 s, users that still wait for their turn finish.
    // On a busy machine k6 can stall for a moment and then send what was due at once, so the peak gets some room.
    assert(r.seen.total >= 40 && r.seen.total <= 6 * 15 + workers && r.seen.peakPerSecond <= 2 * 6 + workers, `rate ${JSON.stringify(r.seen)}`);
  }
  await put({ safety: {} });
});

await step('writes never reach the server unless their address is listed', async () => {
  const bad = await workflow(site.id, [{ type: 'request', name: 'Order', method: 'POST', url: '/orders' }]);
  assert((await plan(site.id, bad.id, { kind: 'smoke', duration: 2 })).status === 400, 'refused when the plan is saved');
  assert((await call('POST', `/api/workflows/${bad.id}/debug`, { siteId: site.id })).status === 400, 'refused as a debug run');
  await put({ safety: { allowedWrites: [{ method: 'POST', path: '/login' }, { method: 'POST', path: '/login-elsewhere' }] } });
  const post = (name: string, url: string) => ({ type: 'request', name, method: 'POST', url, abortOnFail: false });
  const r = await run([{ type: 'set', vars: { page: 'orders' } }, post('Sign in', '/login'), post('Template', '/{{page}}'), post('Redirect', '/login-elsewhere'), post('Dots', '/{{page}}/../login')], { kind: 'smoke', duration: 3 });
  console.log(`  arrived: ${r.seen.writes.join(', ')}`);
  assert(r.seen.writes.sort().join() === 'POST /login,POST /login-elsewhere', `writes ${r.seen.writes}`);
  assert(/blocked POST request in "Template"/.test(r.logs) && /blocked POST redirect/.test(r.logs), 'the log says what was blocked');
  await put({ safety: {} });
});

await step('a failing site stops the test on its own', async () => {
  const r = await run([{ type: 'request', name: 'Open', url: '/broken' }], { kind: 'constant_vus', vus: 3, duration: 120 });
  console.log(`  ${r.status} after ${r.summary.durationSec} s: ${r.stopReason}`);
  assert(r.status === 'stopped' && r.stopReason.startsWith('Safety limit: error rate 100') && r.summary.durationSec < 25, `${r.status} ${r.stopReason}`);
});

const hhmm = (d: Date) => d.toISOString().slice(11, 16);
const minutesFrom = (n: number) => hhmm(new Date(Date.now() + n * 60_000));
const hours = (start: number, end: number) => ({ hours: { timeZone: 'UTC', start: minutesFrom(start), end: minutesFrom(end) } });

await step('outside the allowed hours nothing starts, whoever asks', async () => {
  const p = (await plan(site.id, flow.id, { kind: 'constant_vus', vus: 1, duration: 5 })).data;
  const before = await ok('POST', `/api/plans/${p.id}/start`);
  await waitRun(before.id, ENDED);
  await put({ safety: hours(-120, -60) });
  for (const [path, body] of [[`/api/plans/${p.id}/start`], [`/api/runs/${before.id}/rerun`], [`/api/workflows/${flow.id}/debug`, { siteId: site.id }]] as const) {
    const r = await call('POST', path, body ?? {});
    assert(r.status === 409 && /may only be tested/.test((r.data as any).error), `${path}: ${r.status} ${JSON.stringify(r.data)}`);
  }
  const nightly = await plan(site.id, flow.id, { kind: 'smoke', duration: 5 }, {}, { schedule: `${new Date().getUTCMinutes()} ${(new Date().getUTCHours() + 3) % 24} * * *` });
  assert(nightly.status === 400 && /never falls/.test((nightly.data as any).error), 'schedule outside the hours');
});

await step('a scheduled start is refused as well and the plan says why', async () => {
  await put({ safety: {} });
  const p = (await plan(site.id, flow.id, { kind: 'smoke', duration: 5 }, {}, { schedule: '* * * * *' })).data;
  await put({ safety: hours(-120, -60) });
  let seen: any;
  for (let i = 0; i < 100 && !seen?.scheduleError; i++) {
    await Bun.sleep(1000);
    seen = await ok('GET', `/api/plans/${p.id}`);
  }
  assert(/may only be tested/.test(seen.scheduleError ?? '') && (await ok('GET', `/api/runs?planId=${p.id}`)).length === 0, `scheduleError ${seen.scheduleError}`);
  await ok('DELETE', `/api/plans/${p.id}`);
});

await step('a test that outlives the allowed hours is stopped when they end', async () => {
  const left = 60 - new Date().getUTCSeconds();
  if (left < 20) await Bun.sleep(left * 1000 + 500);
  await put({ safety: hours(-5, 1) });
  const wf = await workflow(site.id, [{ type: 'request', name: 'Hang', url: '/hang', timeoutMs: 100_000 }]);
  const p = await plan(site.id, wf.id, { kind: 'constant_vus', vus: 1, duration: 5 }, { gracefulStopSec: 90 });
  const r = await ok('POST', `/api/plans/${p.data.id}/start`);
  const done = await waitRun(r.id, ENDED);
  assert(done.status === 'stopped' && done.stopReason === 'Safety limit: the allowed hours ended', `${done.status} ${done.stopReason}`);
  assert(new Date(done.finishedAt).getUTCSeconds() < 15, `stopped at ${done.finishedAt}`);
  await put({ safety: {} });
});

await step('limits cannot change under a running test, and a queued test is checked again', async () => {
  const wf = await workflow(free.id, read);
  const long = (await plan(free.id, wf.id, { kind: 'constant_vus', vus: 1, duration: 120 })).data;
  const busy: any[] = [];
  for (let i = await onlineWorkers(); i > 0; i--) busy.push(await begin(`/api/plans/${long.id}/start`));
  assert((await call('PUT', `/api/sites/${free.id}`, { production: true })).status === 409, 'limits of a site under test');
  const p = (await plan(site.id, flow.id, { kind: 'smoke', duration: 5 })).data;
  const queued = await ok('POST', `/api/plans/${p.id}/start`);
  await put({ safety: { maxRate: 3 } });
  for (const b of busy) await ok('POST', `/api/runs/${b.id}/stop`);
  const done = await waitRun(queued.id, ENDED);
  assert(done.status === 'canceled' && /changed while/.test(done.stopReason), `${done.status} ${done.stopReason}`);
  for (const b of busy) await waitRun(b.id, ENDED);
});

for (const s of [site, free]) await ok('DELETE', `/api/sites/${s.id}`);
