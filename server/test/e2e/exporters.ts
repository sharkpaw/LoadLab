// Resource readings from a real node_exporter and a real Netdata that watch the same machine. The workers must reach both:
//   NODE_EXPORTER=http://node:9100/metrics NETDATA='http://netdata:19999/api/v1/allmetrics?format=json' \
//   BASE_URL=http://localhost:8080 TARGET_URL=http://target:8080 ADMIN_PASSWORD=… bun test/e2e/exporters.ts
import { TARGET, EMAIL, PASSWORD, ok, assert, begin, waitRun } from './client';

const env = (name: string) => process.env[name] ?? (console.error(`${name} is not set`), process.exit(2));
const probes = { node: env('NODE_EXPORTER'), netdata: env('NETDATA') };
await ok('POST', '/api/auth/sign-in/email', { email: EMAIL, password: PASSWORD });

const FIELDS = ['cpuCores', 'memoryBytes', 'diskBytes'] as const;
type Averages = Record<(typeof FIELDS)[number], { share: number; avg: number }>;
async function measure(probeUrl: string): Promise<{ siteId: string; runId: string }> {
  const site = await ok('POST', '/api/sites', { name: `Exporter ${Date.now()}`, baseUrl: TARGET, allowedHosts: [new URL(probeUrl).hostname], probeUrl });
  const wf = await ok('POST', '/api/workflows', { siteId: site.id, name: 'Read', status: 'active', definition: { steps: [{ type: 'request', name: 'Open', url: '/record' }] } });
  const plan = await ok('POST', '/api/plans', { siteId: site.id, name: 'Plan', config: { flows: [{ workflowId: wf.id }], profile: { kind: 'constant_vus', vus: 5, duration: 20 } } });
  return { siteId: site.id, runId: (await begin(`/api/plans/${plan.id}/start`)).id };
}

// at the same time on two workers, so both exporters see the same load
const started = { node: await measure(probes.node), netdata: await measure(probes.netdata) };
const result = {} as Record<keyof typeof probes, Averages>;
for (const name of ['node', 'netdata'] as const) {
  const run = await waitRun(started[name].runId, ['completed', 'failed', 'stopped']);
  const rows = (await ok<any[]>('GET', `/api/runs/${run.id}/metrics`)).map((m) => m.resource ?? {});
  result[name] = Object.fromEntries(
    FIELDS.map((f) => {
      const values = rows.map((r) => r[f]).filter((v) => typeof v === 'number');
      return [f, { share: values.length / rows.length, avg: values.reduce((a, b) => a + b, 0) / values.length }];
    }),
  ) as Averages;
  const { cpuCores, memoryBytes, diskBytes } = result[name];
  const text = (r: { share: number; avg: number }, unit: number, digits: number) => `${(r.avg / unit).toFixed(digits)} (${Math.round(r.share * 100)}% of the seconds)`;
  console.log(`${name}: CPU ${text(cpuCores, 1, 2)} cores, memory ${text(memoryBytes, 2 ** 30, 2)} GiB, disk ${text(diskBytes, 2 ** 30, 1)} GiB, missed ${run.summary.resources.missed}`);
  console.log(`  summary: ${JSON.stringify(run.summary.resources)}`);
  await ok('DELETE', `/api/sites/${started[name].siteId}`);
}
for (const name of ['node', 'netdata'] as const) for (const f of FIELDS) assert(result[name][f].share > 0.3, `${name} has too few values for ${f}`);
// the disks can differ, because each exporter sees the root file system of its own mount
const ratio = (f: (typeof FIELDS)[number]) => result.netdata[f].avg / result.node[f].avg;
// Netdata reports a share of the CPU time that the machine got. An overloaded host gives a virtual machine less, so the
// share, and with it the number of cores, comes out too high.
assert(ratio('cpuCores') > 0.7 && ratio('cpuCores') < 1.8, `CPU differs: ${ratio('cpuCores')}`);
assert(ratio('memoryBytes') > 0.8 && ratio('memoryBytes') < 1.25, `memory differs: ${ratio('memoryBytes')}`);
console.log('✓ node_exporter and Netdata agree');
