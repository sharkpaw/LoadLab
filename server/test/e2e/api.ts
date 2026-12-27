// Compares real answers with the OpenAPI document, and starts runs with an external reference and an Idempotency-Key.
//   BASE_URL=http://localhost:8080 TARGET_URL=http://target:8080 ADMIN_PASSWORD=… bun test/e2e/api.ts
import { ENDPOINTS, OPEN_ENDPOINTS } from '../../src/lib/endpoints';
import { TARGET, EMAIL, PASSWORD, ok, assert, asKey, waitRun } from './client';

await ok('POST', '/api/auth/sign-in/email', { email: EMAIL, password: PASSWORD });
const key = await ok('POST', '/api/tokens', { name: 'e2e', scope: 'admin' });
const checked = new Set<string>();
/** Calls a documented endpoint and checks the answer against its documented schema. */
async function api(route: string, params: { id?: string; query?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<any> {
  const [method, url] = route.split(' ');
  const r = await asKey(key.token, method, url.replace(':id', params.id ?? '') + (params.query ?? ''), params.body, params.headers);
  assert(r.status === 200, `${route}: ${r.status} ${JSON.stringify(r.data)}`);
  const res = (ENDPOINTS[route] ?? OPEN_ENDPOINTS[route]).response.safeParse(r.data);
  assert(res.success, `${route} does not match the document: ${res.error?.message}`);
  checked.add(route);
  return r.data;
}
const step = async (name: string, fn: () => Promise<void>) => {
  await fn();
  console.log(`✓ ${name}`);
};

let site: any, wf: any, plan: any, first: any;
await step('answers match the OpenAPI document', async () => {
  for (const r of ['GET /api/health', 'GET /api/ready', 'GET /api/me', 'GET /api/dsl', 'GET /api/overview', 'GET /api/system', 'GET /api/settings', 'GET /api/users', 'GET /api/tokens']) await api(r);
  const doc = await api('GET /api/openapi.json');
  assert(doc.openapi === '3.1.0' && Object.keys(doc.paths).length > 30, 'served document');
  await api('PUT /api/settings', { body: {} });

  site = await api('POST /api/sites', { body: { name: `API ${Date.now()}`, baseUrl: TARGET, production: true, targets: [{ name: 'A', baseUrl: TARGET }] } });
  await api('PUT /api/sites/:id', { id: site.id, body: { description: 'x' } });
  await api('GET /api/sites');
  await api('GET /api/sites/:id', { id: site.id });
  await api('POST /api/sites/:id/probe', { id: site.id, body: {} });

  const definition = { steps: [{ type: 'request', name: 'Open', url: '/record' }] };
  wf = await api('POST /api/workflows', { body: { siteId: site.id, name: 'Flow', status: 'active', definition } });
  await api('POST /api/workflows/validate', { body: { definition: { steps: 'wrong' }, siteId: site.id } });
  await api('POST /api/workflows/validate', { body: { definition } });
  await api('PUT /api/workflows/:id', { id: wf.id, body: { definition: { ...definition, resetSession: false } } });
  await api('GET /api/workflows', { query: `?siteId=${site.id}` });
  await api('GET /api/workflows/:id', { id: wf.id });
  await api('GET /api/workflows/:id/versions', { id: wf.id });
  const copy = await api('POST /api/workflows/:id/duplicate', { id: wf.id });
  await api('DELETE /api/workflows/:id', { id: copy.id });

  const config = { flows: [{ workflowId: wf.id }], profile: { kind: 'constant_vus', vus: 1, duration: 4 } };
  plan = await api('POST /api/plans', { body: { siteId: site.id, name: 'Plan', config } });
  await api('POST /api/plans/preview', { body: { siteId: site.id, config } });
  await api('POST /api/plans/preview', { body: { siteId: site.id, config: {} } });
  await api('PUT /api/plans/:id', { id: plan.id, body: { notes: 'x' } });
  await api('GET /api/plans/:id', { id: plan.id });
});

const start = (id: string, idempotency: string | null, body: unknown = {}) => asKey(key.token, 'POST', `/api/plans/${id}/start`, body, idempotency ? { 'idempotency-key': idempotency } : {});

await step('the same Idempotency-Key never starts a second run', async () => {
  const headers = { 'idempotency-key': 'order-1' };
  first = await api('POST /api/plans/:id/start', { id: plan.id, headers, body: { externalRef: 'job-1' } });
  assert(first.replayed === false && first.externalRef === 'job-1', JSON.stringify(first));
  const again = await api('POST /api/plans/:id/start', { id: plan.id, headers, body: { externalRef: 'job-1' } });
  assert(again.id === first.id && again.replayed === true, 'replay');
  const taken = (id: string) => waitRun(id, ['running', 'completed', 'failed', 'stopped']);
  await taken(first.id);
  // also when they arrive together
  const many = await Promise.all(Array.from({ length: 12 }, () => start(plan.id, 'burst', { externalRef: 'job-2' })));
  assert(many.every((r) => r.status === 200) && new Set(many.map((r) => r.data.id)).size === 1 && many.filter((r) => !r.data.replayed).length === 1, JSON.stringify(many.map((r) => [r.status, r.data.id, r.data.replayed])));
  await taken(many[0].data.id);
  assert((await start(plan.id, 'order-1', { externalRef: 'other' })).status === 409, 'same key, different request');
  assert((await start(plan.id, 'x'.repeat(201))).status === 400, 'key too long');
  // the keys of two callers don't meet
  const second = await ok('POST', '/api/tokens', { name: 'e2e 2', scope: 'run' });
  const theirs = await asKey(second.token, 'POST', `/api/plans/${plan.id}/start`, { externalRef: 'job-1' }, headers);
  assert(theirs.data.id !== first.id && !theirs.data.replayed, 'another caller');
  await ok('DELETE', `/api/tokens/${second.id}`);
  const runs = await api('GET /api/runs', { query: `?planId=${plan.id}&limit=500` });
  assert(runs.length === 3, `${runs.length} runs`);
});

await step('a replay works even when a new start would be refused', async () => {
  for (const r of await api('GET /api/runs', { query: `?planId=${plan.id}` })) await waitRun(r.id, ['completed', 'failed', 'stopped', 'canceled']);
  await api('PUT /api/sites/:id', { id: site.id, body: { safety: { maxDurationSec: 1 } } });
  assert((await start(plan.id, 'new')).status === 400, 'refused by the limit');
  assert((await start(plan.id, 'order-1', { externalRef: 'job-1' })).data.id === first.id, 'replay');
  await api('PUT /api/sites/:id', { id: site.id, body: { safety: {} } });
});

await step('runs can be found by the external reference; results match the document', async () => {
  const [found, ...more] = await api('GET /api/runs', { query: '?externalRef=job-2&status=completed' });
  assert(found?.externalRef === 'job-2' && !more.length, 'search');
  const run = await api('GET /api/runs/:id', { id: first.id });
  assert(run.externalRef === 'job-1' && run.status === 'completed', 'run');
  assert((await api('GET /api/runs/:id/metrics', { id: first.id })).length > 0, 'metrics');
  await api('POST /api/runs/:id/baseline', { id: first.id });
  await api('POST /api/runs/:id/gate', { id: found.id, body: { p95Pct: 500 } });
  await api('GET /api/runs/compare', { query: `?a=${first.id}&b=${found.id}` });
  await api('GET /api/sites/:id/benchmark', { id: site.id });
  await api('GET /api/plans', { query: `?siteId=${site.id}` });
  const rerun = await api('POST /api/runs/:id/rerun', { id: first.id, headers: { 'idempotency-key': 'again' }, body: { externalRef: 'job-3' } });
  await api('POST /api/runs/:id/stop', { id: rerun.id, body: { force: false } });
  await waitRun(rerun.id, ['completed', 'failed', 'stopped', 'canceled']);
  const debug = await api('POST /api/workflows/:id/debug', { id: wf.id, body: { siteId: site.id } });
  await waitRun(debug.id, ['completed', 'failed', 'stopped', 'canceled']);
  await api('GET /api/runs/:id', { id: debug.id });
  await api('DELETE /api/runs/:id', { id: debug.id });
});

await step('requests that do not match the document are refused', async () => {
  for (const [method, url, body] of [
    ['POST', '/api/plans', { siteId: site.id, name: 'x' }],
    ['POST', '/api/workflows', { name: 'x', definition: { steps: [] } }],
    ['PUT', `/api/sites/${site.id}`, { safety: { maxRps: 1 } }],
    ['PUT', `/api/sites/${site.id}`, { production: 'yes' }],
    ['GET', '/api/runs?limit=many', undefined],
    ['GET', '/api/runs?status=unknown', undefined],
    ['POST', `/api/plans/${plan.id}/start`, { externalRef: 5 }],
  ] as const) {
    const r = await asKey(key.token, method, url, body);
    assert(r.status === 400 && Array.isArray(r.data.details), `${method} ${url}: ${r.status} ${JSON.stringify(r.data)}`);
  }
});

await step('test servers', async () => {
  const s = await api('POST /api/test-servers', { body: { name: 'Mac', kind: 'computer', labels: ['a', 'a'] } });
  assert(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/.test(s.code) && s.key === null && s.labels.length === 1, `new: ${JSON.stringify(s)}`);
  const again = await api('POST /api/test-servers/:id/pairing', { id: s.id });
  assert(again.code !== s.code, 'new code');
  const changed = await api('PUT /api/test-servers/:id', { id: s.id, body: { location: 'Desk' } });
  assert(changed.location === 'Desk' && changed.name === 'Mac' && changed.kind === 'computer', `changed: ${JSON.stringify(changed)}`);
  // for installs that read the key from a file
  const { key: secret, code, id } = await api('POST /api/test-servers', { body: { name: 'Server', issueKey: true } });
  assert(secret.startsWith(`lla_${id}.`) && code === null, 'key');
  assert(!('key' in (await api('GET /api/test-servers/:id', { id }))) && (await api('GET /api/test-servers')).length >= 2, 'list');
  const poll = await asKey(secret.split('.').slice(0, 2).join('.'), 'POST', '/api/agent/poll', { instance: 'x' });
  assert(poll.status === 400, `the key works, the empty report does not: ${poll.status}`);
  for (const x of [s.id, id]) await api('DELETE /api/test-servers/:id', { id: x });
});

await step('keys and the rest', async () => {
  const k = await api('POST /api/tokens', { body: { name: 'x', siteIds: [site.id], expiresAt: '2090-01-01T00:00:00+03:00' } });
  await api('POST /api/tokens/:id/rotate', { id: k.id, body: { overlapSec: 60 } });
  await api('GET /api/tokens');
  await api('DELETE /api/tokens/:id', { id: k.id });
  await api('GET /api/webhooks');
  await api('POST /api/system/cleanup', { body: { olderThanDays: 3650 } });
  await api('DELETE /api/plans/:id', { id: plan.id });
  await api('DELETE /api/sites/:id', { id: site.id });
});

const rest = Object.keys(ENDPOINTS).filter((r) => !checked.has(r));
console.log(`${checked.size} endpoints compared; not covered here: ${rest.join(', ')}`);
await ok('DELETE', `/api/tokens/${key.id}`);
