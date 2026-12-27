// Use docker-compose.demo.yml and set TARGET_URL to the demo service on port 8080.
import { checkGate } from './check-gate';
import { TARGET, EMAIL, PASSWORD, ok, call, assert, waitRun } from './client';

await ok('POST', '/api/auth/sign-in/email', { email: EMAIL, password: PASSWORD });
const targets = [
  { name: 'Green', baseUrl: TARGET + '/fast', tag: 'S', marker: 'canary-green', variables: { region: 'north' } },
  { name: 'Blue', baseUrl: TARGET + '/slow', tag: 'L', marker: 'canary-blue', variables: { region: 'south' } },
];
const site = await ok('POST', '/api/sites', { name: 'Tenant lab ' + Date.now(), baseUrl: TARGET, targets, probeUrl: TARGET + '/metrics' });
const path = '/api/sites/' + site.id;
assert((await call('PUT', path, { probeUrl: 'https://other.example.org' })).status === 400, 'foreign probe');
assert((await call('PUT', path, { targets: [{ ...targets[0], baseUrl: 'https://other.example.org' }, targets[1]] })).status === 400, 'foreign target');

async function run(name: string, leak: boolean, workers: number, rate: number) {
  const wf = await ok('POST', '/api/workflows', {
    siteId: site.id, name, status: 'active',
    definition: { steps: [{ type: 'request', name: 'Read record', url: leak ? '/leak' : '/record', query: { region: '{{region}}' } }] },
  });
  const plan = await ok('POST', '/api/plans', {
    name, siteId: site.id,
    config: { flows: [{ workflowId: wf.id, weight: 1 }], options: { workers },
      profile: { kind: 'constant_rate', duration: leak ? 60 : 14, rate, preAllocatedVUs: 8, maxVUs: 16 } },
  });
  const start = await ok('POST', '/api/plans/' + plan.id + '/start');
  if (!leak) {
    await waitRun(start.id, ['running']);
    const deadline = Date.now() + 11000;
    let live = false;
    while (!live && Date.now() < deadline) {
      const status = await ok('GET', '/api/runs/' + start.id);
      live = ['target', 'tag'].every((dim) => status.liveSteps?.some((s: any) => s.dimension === dim && s.count > 0));
      if (!live) await Bun.sleep(500);
    }
    assert(live, 'live target and tag metrics');
  }
  const done = await waitRun(start.id, ['completed', 'failed', 'stopped']);
  console.log(name, done.id, done.status, done.summary?.requests, done.summary?.resources);
  if (leak) {
    assert(done.status === 'failed' && done.summary.isolation?.step === 'Read record', 'isolation alarm');
    assert(done.summary.durationSec < 10 && !JSON.stringify(done).includes('private-response-fixture'), 'early stop without body');
  } else {
    assert(done.status === 'completed', 'completed');
    const rows = done.summary.steps.filter((s: any) => s.dimension === 'target');
    assert(rows.length === 2 && rows.reduce((n: number, r: any) => n + r.count, 0) === done.summary.requests, 'per-target counts');
    assert(rows.find((s: any) => s.step === 'Blue').p50 > rows.find((s: any) => s.step === 'Green').p50, 'slow tenant median');
    assert(done.summary.steps.filter((s: any) => s.dimension === 'tag').length === 2, 'tags');
    const metrics = await ok('GET', '/api/runs/' + done.id + '/metrics');
    assert(metrics.some((p: any) => p.resource?.memoryBytes && p.resource.diskBytes && p.resource.cpuCores > 0), 'resource readings');
  }
  return done;
}

// A redirect inside the target is followed to the record; one that leaves the allowlist fails and is not requested.
for (const [url, passes] of [['/moved', true], ['/away', false]] as const) {
  const wf = await ok('POST', '/api/workflows', { siteId: site.id, name: 'Redirect ' + url, status: 'active',
    definition: { steps: [{ type: 'request', name: 'Open', url, ...(passes ? { checks: [{ type: 'bodyContains', value: 'canary-' }] } : {}) }] } });
  const plan = await ok('POST', '/api/plans', { name: 'Redirect ' + url, siteId: site.id,
    config: { flows: [{ workflowId: wf.id, weight: 1 }], profile: { kind: 'constant_rate', duration: 4, rate: 4, preAllocatedVUs: 4, maxVUs: 8 } } });
  const start = await ok('POST', '/api/plans/' + plan.id + '/start');
  const done = await waitRun(start.id, ['completed', 'failed', 'stopped']);
  const flow = done.summary.flows[0];
  console.log('Redirect', url, done.id, done.status, flow);
  assert(passes ? flow.completed > 0 && flow.aborted === 0 : flow.completed === 0 && flow.aborted > 0, 'redirect ' + url);
}

// The same holds for a site without targets, and for the page inspector.
{
  const plain = await ok('POST', '/api/sites', { name: 'Redirect lab ' + Date.now(), baseUrl: TARGET + '/fast' });
  for (const [url, passes] of [['/moved', true], ['/away', false]] as const) {
    assert((await call('POST', '/api/sites/' + plain.id + '/probe', { path: '/fast' + url })).status === (passes ? 200 : 400), 'inspect ' + url);
    const wf = await ok('POST', '/api/workflows', { siteId: plain.id, name: 'Plain redirect ' + url, status: 'active',
      definition: { steps: [{ type: 'request', name: 'Open', url }] } });
    const start = await ok('POST', '/api/workflows/' + wf.id + '/debug', { siteId: plain.id });
    const done = await waitRun(start.id, ['completed', 'failed', 'stopped']);
    const flow = done.summary.flows[0];
    assert(passes ? flow.completed === 1 : flow.completed === 0, 'plain redirect ' + url);
  }
  await ok('DELETE', '/api/sites/' + plain.id);
}

const reference = await run('Reference', false, 1, 8);
await ok('POST', '/api/runs/' + reference.id + '/baseline', { value: true });
await run('Isolation drill', true, 2, 8);
const candidate = await run('Steady traffic', false, 2, 12);
await checkGate(candidate.id, reference.id);
