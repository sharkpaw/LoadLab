// What scoped and site-limited API keys may and may not do, over REST and MCP. Needs a running stack:
//   BASE_URL=http://localhost:8080 TARGET_URL=http://target:8080 ADMIN_PASSWORD=… bun test/e2e/keys.ts
import { TARGET, EMAIL, PASSWORD, ok, call, assert, asKey, begin, mcpTool, waitRun } from './client';

await ok('POST', '/api/auth/sign-in/email', { email: EMAIL, password: PASSWORD });
const site = (name: string) => ok('POST', '/api/sites', { name: `${name} ${Date.now()}`, baseUrl: TARGET, variables: { password: 'secret-value' } });
const definition = { steps: [{ type: 'request', name: 'Open', url: '/record' }] };
const [mine, other] = [await site('Mine'), await site('Other')];
const setup = async (siteId: string) => {
  const wf = await ok('POST', '/api/workflows', { siteId, name: 'Read', status: 'active', definition });
  const plan = await ok('POST', '/api/plans', { siteId, name: 'Plan', config: { flows: [{ workflowId: wf.id }], profile: { kind: 'constant_vus', vus: 1, duration: 3 } } });
  const run = await begin(`/api/plans/${plan.id}/start`);
  return { wf, plan, run };
};
const own = await setup(mine.id);
const foreign = await setup(other.id);
const shared = await ok('POST', '/api/workflows', { name: 'Shared', status: 'active', definition });
await waitRun(foreign.run.id, ['completed']);

const key = async (body: Record<string, unknown>) => ok('POST', '/api/tokens', { name: 'e2e', ...body });
const status = async (token: string, method: string, path: string, body?: unknown) => (await asKey(token, method, path, body)).status;
const expectStatus = async (token: string, cases: [number, string, string, unknown?][]) => {
  for (const [want, method, path, body] of cases) {
    const got = await status(token, method, path, body);
    assert(got === want, `${method} ${path} → ${got}, expected ${want}`);
  }
};

assert((await call('POST', '/api/tokens', { name: 'x', scope: 'admin', siteIds: [mine.id] })).status === 400, 'site-limited admin key');
assert((await call('POST', '/api/tokens', { name: 'x', scope: 'owner' })).status === 400, 'unknown scope');
assert((await call('POST', '/api/tokens', { name: 'x', expiresAt: '2020-01-01T00:00:00Z' })).status === 400, 'expiry in the past');

const read = await key({});
assert(read.scope === 'read', 'new keys are read-only unless asked otherwise');
await expectStatus(read.token, [
  [200, 'GET', '/api/sites'],
  [200, 'GET', `/api/runs/${foreign.run.id}`],
  [403, 'POST', `/api/plans/${own.plan.id}/start`],
  [403, 'POST', '/api/sites', { name: 'x', baseUrl: TARGET }],
  [403, 'GET', '/api/tokens'],
  [403, 'GET', '/api/users'],
]);
assert(!JSON.stringify((await asKey(read.token, 'GET', '/api/sites')).data).includes('secret-value'), 'read keys do not see variable values');

const run = await key({ scope: 'run' });
await expectStatus(run.token, [
  [200, 'POST', `/api/plans/${own.plan.id}/start`],
  [403, 'PUT', `/api/sites/${mine.id}`, { description: 'x' }],
  [403, 'POST', `/api/runs/${own.run.id}/baseline`, { value: true }],
]);

const manage = await key({ scope: 'manage' });
await expectStatus(manage.token, [
  [200, 'PUT', `/api/sites/${mine.id}`, { description: 'x' }],
  [403, 'POST', '/api/tokens', { name: 'x', scope: 'admin' }],
  [403, 'POST', '/api/system/cleanup', { olderThanDays: 0, mode: 'runs' }],
]);

// a key for one site: the other site's records do not exist for it, whichever way it asks
const limited = await key({ scope: 'manage', siteIds: [mine.id] });
const include = { steps: [{ type: 'include', workflowId: foreign.wf.id }] };
const planOf = (siteId: string, workflowId: string) => ({ siteId, name: 'x', config: { flows: [{ workflowId }], profile: { kind: 'smoke' } } });
await expectStatus(limited.token, [
  [200, 'GET', `/api/sites/${mine.id}`],
  [200, 'PUT', `/api/sites/${mine.id}`, { description: 'y' }],
  [200, 'GET', `/api/workflows/${shared.id}`],
  [200, 'POST', '/api/plans', planOf(mine.id, shared.id)],
  [403, 'PUT', `/api/sites/${mine.id}`, { allowedHosts: ['other.example.org'] }],
  [403, 'POST', '/api/sites', { name: 'x', baseUrl: TARGET }],
  [403, 'GET', '/api/overview'],
  [403, 'GET', '/api/system'],
  [403, 'PUT', `/api/workflows/${shared.id}`, { name: 'x' }],
  [403, 'DELETE', `/api/workflows/${shared.id}`],
  [403, 'POST', '/api/workflows', { name: 'x', definition }],
  [404, 'GET', `/api/sites/${other.id}`],
  [404, 'GET', `/api/sites/${other.id.toUpperCase()}`],
  [404, 'PUT', `/api/sites/${other.id}`, { description: 'x' }],
  [404, 'DELETE', `/api/sites/${other.id}`],
  [404, 'GET', `/api/sites/${other.id}/benchmark`],
  [404, 'POST', `/api/sites/${other.id}/probe`, { path: '/' }],
  [404, 'GET', `/api/workflows/${foreign.wf.id}`],
  [404, 'GET', `/api/workflows/${foreign.wf.id}/versions`],
  [404, 'POST', `/api/workflows/${foreign.wf.id}/duplicate`],
  [404, 'POST', `/api/workflows/${own.wf.id}/debug`, { siteId: other.id }],
  [404, 'PUT', `/api/workflows/${own.wf.id}`, { siteId: other.id }],
  [404, 'GET', `/api/plans/${foreign.plan.id}`],
  [404, 'PUT', `/api/plans/${own.plan.id}`, { siteId: other.id }],
  [404, 'POST', `/api/plans/${foreign.plan.id}/start`],
  [404, 'DELETE', `/api/plans/${foreign.plan.id}`],
  [400, 'POST', '/api/plans', planOf(mine.id, foreign.wf.id)],
  [404, 'POST', '/api/plans', planOf(other.id, own.wf.id)],
  [404, 'GET', `/api/runs/${foreign.run.id}`],
  [404, 'GET', `/api/runs/${foreign.run.id}/metrics`],
  [404, 'GET', `/api/runs/${foreign.run.id}/live`],
  [404, 'POST', `/api/runs/${foreign.run.id}/stop`],
  [404, 'POST', `/api/runs/${foreign.run.id}/rerun`],
  [404, 'POST', `/api/runs/${foreign.run.id}/gate`, {}],
  [404, 'POST', `/api/runs/${foreign.run.id}/baseline`, { value: true }],
  [404, 'DELETE', `/api/runs/${foreign.run.id}`],
  [404, 'GET', `/api/runs/compare?a=${own.run.id}&b=${foreign.run.id}`],
]);
const validated = await asKey(limited.token, 'POST', '/api/workflows/validate', { definition: include, siteId: mine.id });
assert(validated.data.ok === false && !validated.data.resolvedSteps.length, 'including a foreign workflow does not reveal it');
for (const [path, id] of [['sites', other.id], ['workflows', foreign.wf.id], ['plans', foreign.plan.id], ['runs', foreign.run.id]]) {
  for (const query of ['', `?siteId=${other.id}`]) {
    const list = await asKey(limited.token, 'GET', `/api/${path}${query}`);
    assert(list.status === 200 && !list.data.some((r: any) => r.id === id), `foreign records in /api/${path}${query}`);
  }
}

// MCP follows the same rules
const readTools = (await mcpTool(read.token, null)).map((t: any) => t.name);
assert(readTools.includes('list_runs') && !readTools.includes('stop_run') && !readTools.includes('create_site'), 'MCP tools of a read key');
assert((await mcpTool(limited.token, 'get_run_results', { id: foreign.run.id })).startsWith('Error: Run not found'), 'MCP hides foreign runs');
assert(!(await mcpTool(limited.token, 'list_runs', { limit: 500 })).includes(foreign.run.id), 'MCP lists own runs only');

// replacing the secret
const first = await ok('POST', `/api/tokens/${run.id}/rotate`, { overlapSec: 3 });
assert(first.scope === 'run' && first.token !== run.token, 'rotated key keeps its scope');
await expectStatus(run.token, [[200, 'GET', '/api/me']]);
await Bun.sleep(3500);
await expectStatus(run.token, [[401, 'GET', '/api/me']]);
const second = await ok('POST', `/api/tokens/${run.id}/rotate`);
await expectStatus(first.token, [[401, 'GET', '/api/me']]);
await expectStatus(second.token, [[200, 'GET', '/api/me']]);

const short = await key({ expiresAt: new Date(Date.now() + 2000).toISOString() });
await expectStatus(short.token, [[200, 'GET', '/api/me']]);
await Bun.sleep(2500);
await expectStatus(short.token, [[401, 'GET', '/api/me']]);
assert((await mcpTool(short.token, null)) === null, 'expired key over MCP');

for (const k of [read, run, manage, limited, short]) await ok('DELETE', `/api/tokens/${k.id}`);
await expectStatus(manage.token, [[401, 'GET', '/api/me']]);
for (const s of [mine, other]) {
  for (const r of await ok<any[]>('GET', `/api/runs?siteId=${s.id}`)) if (!r.finishedAt) await waitRun(r.id, ['completed', 'failed', 'stopped', 'canceled']);
  await ok('DELETE', `/api/sites/${s.id}`);
}
await ok('DELETE', `/api/workflows/${shared.id}`);
console.log('✓ API key scopes, site limits, expiry and rotation over REST and MCP');
