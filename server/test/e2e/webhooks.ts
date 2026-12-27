// Webhooks from a real run to a real receiver. Same target as the other tests, and LoadLab started with
// WEBHOOK_PRIVATE_HOSTS=<host of TARGET_URL>:
//   BASE_URL=http://localhost:8080 TARGET_URL=http://target:8080 ADMIN_PASSWORD=… bun test/e2e/webhooks.ts
import crypto from 'node:crypto';
import { TARGET, EMAIL, PASSWORD, ok, call, assert, asKey, begin, onlineWorkers, waitRun } from './client';

await ok('POST', '/api/auth/sign-in/email', { email: EMAIL, password: PASSWORD });
const step = async (name: string, fn: () => Promise<void>) => {
  await fn();
  console.log(`✓ ${name}`);
};
const ENDED = ['completed', 'failed', 'stopped', 'canceled'];
const ALL = ['run.started', 'run.finished', 'run.failed', 'run.isolation', 'run.regression'];
const newSite = (name: string, body: object = {}) => ok('POST', '/api/sites', { name: `${name} ${Date.now()}`, baseUrl: TARGET, ...body });
const targets = ['green', 'blue'].map((n) => ({ name: n, baseUrl: `${TARGET}/${n === 'blue' ? 'slow' : 'fast'}`, marker: `canary-${n}` }));
const site = await newSite('Webhooks');
const other = await newSite('Other');
const tenants = await newSite('Tenants', { targets });
const fetchTarget = async (path: string) => JSON.parse((await ok('POST', `/api/sites/${site.id}/probe`, { path })).jsonPreview);
const hook = (body: object = {}) => ({ name: 'Receiver', url: `${TARGET}/hook`, events: ALL, ...body });

async function start(siteId: string, url: string, profile: object, planId?: string, queue = false) {
  if (!planId) {
    const wf = await ok('POST', '/api/workflows', { siteId, name: 'Flow', status: 'active', definition: { steps: [{ type: 'request', name: 'Open', url, abortOnFail: false }] } });
    planId = (await ok('POST', '/api/plans', { siteId, name: 'Plan', config: { flows: [{ workflowId: wf.id }], profile } })).id as string;
  }
  const r = queue ? await ok('POST', `/api/plans/${planId}/start`) : await begin(`/api/plans/${planId}/start`);
  return { id: r.id as string, planId };
}

async function received(count: number, seconds = 15, filter = (_: any) => true) {
  const all: any[] = [];
  const take = async () => {
    for (let h; (h = await fetchTarget('/hooks')); ) all.push({ ...h, json: JSON.parse(h.body) });
  };
  for (let i = 0; i < seconds * 2 && all.filter(filter).length < count; i++) {
    await Bun.sleep(500);
    await take();
  }
  // nothing more than expected may follow
  await Bun.sleep(2500);
  await take();
  return all.filter(filter);
}

function verify(h: any, secret: string) {
  const { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': sig } = h.headers;
  const want = crypto.createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${ts}.${h.body}`).digest('base64');
  assert(sig === `v1,${want}` && Math.abs(Date.now() / 1000 - Number(ts)) < 60 && h.json.id === id, 'signature');
}

await step('addresses inside the network are refused', async () => {
  for (const url of ['http://example.com/', 'https://localhost/', 'https://127.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/latest', 'https://redis:6379/', 'https://10.0.0.1/', 'https://a:b@example.com/', 'nonsense']) {
    const r = await call('POST', '/api/webhooks', hook({ url }));
    assert(r.status === 400, `${url}: ${r.status} ${JSON.stringify(r.data)}`);
  }
});

// left over from a run that was interrupted
for (const w of await ok<any[]>('GET', '/api/webhooks')) if (w.url.startsWith(TARGET)) await ok('DELETE', `/api/webhooks/${w.id}`);
while (await fetchTarget('/hooks'));
const main = await ok('POST', '/api/webhooks', hook());
await step('a ping arrives signed, and the secret is shown once', async () => {
  assert(/^whsec_/.test(main.secret) && !('secret' in (await ok('GET', `/api/webhooks/${main.id}`))), 'secret');
  assert(!JSON.stringify(await ok('GET', '/api/webhooks')).includes(main.secret.slice(6)), 'secret in the list');
  await ok('POST', `/api/webhooks/${main.id}/test`);
  const [ping] = await received(1);
  assert(ping?.json.event === 'ping', 'ping');
  verify(ping, main.secret);
  const { secret } = await ok('POST', `/api/webhooks/${main.id}/secret`);
  await ok('POST', `/api/webhooks/${main.id}/test`);
  verify((await received(1))[0], secret);
  main.secret = secret;
});

await step('a run reports its start and its result', async () => {
  const { id } = await start(site.id, '/record', { kind: 'constant_vus', vus: 1, duration: 4 });
  const got = await received(2, 40);
  assert(got.map((h) => h.json.event).join() === 'run.started,run.finished', got.map((h) => h.json.event).join());
  for (const h of got) verify(h, main.secret);
  const { run } = got[1].json;
  assert(run.id === id && run.status === 'completed' && run.siteId === site.id && run.summary.requests > 0 && run.summary.latencyMs.p95 > 0 && run.url.endsWith(id), JSON.stringify(run));
});

await step('a leak is reported without anything from the response', async () => {
  const { id } = await start(tenants.id, '/leak', { kind: 'constant_vus', vus: 2, duration: 30 });
  await waitRun(id, ENDED);
  const got = await received(3, 20);
  const events = got.map((h) => h.json.event).sort().join();
  assert(events === 'run.failed,run.isolation,run.started', events);
  const leak = got.find((h) => h.json.event === 'run.isolation')!.json.isolation;
  assert(leak.step === 'Open' && leak.target !== leak.foreign, JSON.stringify(leak));
  assert(!got.some((h) => /private-response-fixture|canary-/.test(h.body)), 'response text in a webhook');
});

await step('a slower run than the baseline of the same plan is a regression', async () => {
  const profile = { kind: 'constant_vus', vus: 2, duration: 4 };
  await fetchTarget('/tune?20');
  const base = await start(site.id, '/tunable', profile);
  await waitRun(base.id, ENDED);
  await ok('POST', `/api/runs/${base.id}/baseline`, { value: true });
  await fetchTarget('/tune?200');
  const slow = await start(site.id, '', profile, base.planId);
  await waitRun(slow.id, ENDED);
  const got = (await received(5, 20)).filter((h) => h.json.event === 'run.regression');
  assert(got.length === 1 && got[0].json.run.id === slow.id && got[0].json.regression.baselineId === base.id, `${got.length} regressions`);
  assert(got[0].json.regression.checks.map((c: any) => c.key).join() === 'p95', JSON.stringify(got[0].json.regression));
  // another plan is not comparable with this baseline
  const third = await start(site.id, '/tunable', profile);
  await waitRun(third.id, ENDED);
  assert(!(await received(2, 20)).some((h) => h.json.event === 'run.regression'), 'regression across plans');
});

await step('a canceled run reports only its end', async () => {
  const long = { kind: 'constant_vus', vus: 1, duration: 60 };
  const busy: { id: string }[] = [];
  for (let i = await onlineWorkers(); i > 0; i--) busy.push(await start(site.id, '/record', long));
  const queued = await start(site.id, '/record', long, undefined, true);
  await ok('POST', `/api/runs/${queued.id}/stop`);
  for (const b of busy) await ok('POST', `/api/runs/${b.id}/stop`);
  for (const b of busy) await waitRun(b.id, ENDED);
  const got = (await received(2 * busy.length + 1, 20)).filter((h) => h.json.run.id === queued.id);
  assert(got.length === 1 && got[0].json.event === 'run.finished' && got[0].json.run.status === 'canceled', got.map((h) => h.json.event).join());
});

await step('a webhook for one site stays with that site, and so does a key', async () => {
  const key = await ok('POST', '/api/tokens', { name: 'e2e', scope: 'manage', siteIds: [other.id] });
  const status = async (method: string, path: string, body?: object) => (await asKey(key.token, method, path, body)).status;
  assert((await status('POST', '/api/webhooks', hook())) === 403, 'webhook for all sites');
  assert((await status('POST', '/api/webhooks', hook({ siteId: site.id }))) === 404, 'webhook for a foreign site');
  assert((await status('GET', `/api/webhooks/${main.id}`)) === 404 && (await status('GET', `/api/webhooks/${main.id}/deliveries`)) === 404, 'foreign webhook');
  const own = (await asKey(key.token, 'POST', '/api/webhooks', hook({ siteId: other.id, events: ['run.finished'] }))).data;
  assert((await status('PUT', `/api/webhooks/${own.id}`, { siteId: null })) === 403, 'widening');
  assert((await asKey(key.token, 'GET', '/api/webhooks')).data.length === 1, 'list');
  await ok('PUT', `/api/webhooks/${main.id}`, { enabled: false });
  for (const s of [site, other]) await waitRun((await start(s.id, '/record', { kind: 'constant_vus', vus: 1, duration: 2 })).id, ENDED);
  const got = await received(1, 20);
  assert(got.length === 1 && got[0].json.run.siteId === other.id, `${got.length} events`);
  await ok('DELETE', `/api/tokens/${key.id}`);
  await ok('DELETE', `/api/webhooks/${own.id}`);
});

await step('failed deliveries are repeated with the same id, redirects are not followed', async () => {
  const flaky = await ok('POST', '/api/webhooks', hook({ url: `${TARGET}/hook?fail` }));
  const moved = await ok('POST', '/api/webhooks', hook({ url: `${TARGET}/hook?redirect` }));
  for (const w of [flaky, moved]) await ok('POST', `/api/webhooks/${w.id}/test`);
  await Bun.sleep(5000);
  const [first] = await ok('GET', `/api/webhooks/${flaky.id}/deliveries`);
  assert(first.status === 'pending' && first.attempts === 1 && first.responseStatus === 500, JSON.stringify(first));
  const [redirect] = await ok('GET', `/api/webhooks/${moved.id}/deliveries`);
  assert(redirect.status === 'pending' && redirect.responseStatus === 302, JSON.stringify(redirect));
  await ok('DELETE', `/api/webhooks/${moved.id}`);
  const got = await received(2, 45, (h) => h.headers['webhook-id'] === first.id);
  assert(got.length === 2, `${got.length} attempts`);
  const [done] = await ok('GET', `/api/webhooks/${flaky.id}/deliveries`);
  assert(done.status === 'delivered' && done.attempts === 2, JSON.stringify(done));
  await ok('DELETE', `/api/webhooks/${flaky.id}`);
});

await ok('DELETE', `/api/webhooks/${main.id}`);
for (const s of [site, other, tenants]) await ok('DELETE', `/api/sites/${s.id}`);
