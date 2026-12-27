import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseProbe, probeHeaders, ResourceProbe, resourceStats } from '../src/worker/probe';

test('node and container counters use elapsed time and ignore idle and resets', () => {
  const first = parseProbe('node_cpu_seconds_total{mode="user"} 8\nnode_cpu_seconds_total{mode="idle"} 99', 10);
  const { reading } = parseProbe('node_cpu_seconds_total{mode="user"} 9\nnode_memory_MemTotal_bytes 12\nnode_memory_MemAvailable_bytes 4\nnode_filesystem_size_bytes{mountpoint="/"} 50\nnode_filesystem_free_bytes{mountpoint="/"} 13\npg_stat_activity_count 3', 2010, first.counter);
  expect(reading).toEqual({ cpuCores: 0.5, memoryBytes: 8, diskBytes: 37, pgConnections: 3 });
  expect(parseProbe('container_cpu_usage_seconds_total 2\ncontainer_memory_working_set_bytes 13', 2010, first.counter).reading).toEqual({ memoryBytes: 13 });
  expect(resourceStats([{ resource: reading, rps: 2 }, { rps: 10 }]).cpuSecondsPerRequest).toBe(0.25);
});

test('Netdata allmetrics and normalized JSON discard unrecognized or negative fields', () => {
  expect(parseProbe('{"cpu.cpu0":{},"system.cpu":{"dimensions":{"idle":{"value":75}}},"system.ram":{"dimensions":{"used":{"value":2}},"units":"MiB"}}', 0).reading).toEqual({ cpuCores: 0.25, memoryBytes: 2097152 });
  expect(parseProbe('{"cpuCores":0.2,"secret":"x","diskBytes":-1}', 0).reading).toEqual({ cpuCores: 0.2 });
});

const fixture = (name: string) => readFileSync(path.join(import.meta.dir, 'fixtures', name), 'utf8');

test('real Netdata 2 output: no charts per core, the root disk is "/"', () => {
  const { reading, busy } = parseProbe(fixture('netdata-2.13.json'), 0);
  // idle 52.21 %, waiting for the disk 3.74 %
  expect(busy).toBeCloseTo(0.4405, 3);
  expect(reading).toEqual({ memoryBytes: 7870.953125 * 1024 ** 2, diskBytes: 112.7986832 * 1024 ** 3 });
});

test('real node_exporter output: only the root file system, waiting is not CPU time', () => {
  const text = fixture('node-exporter-1.13.txt');
  const first = parseProbe(text, 0);
  expect(first.reading.diskBytes).toBe(1.9682557952e10 - 1.3467918336e10);
  expect(first.reading.memoryBytes).toBeGreaterThan(5e9);
  expect(first.reading.cpuCores).toBeUndefined();
  // one core busy for one second; idle and iowait also move on
  const later = text.replace(/(cpu="0",mode="user"\} )(\S+)/, (_, l, v) => l + (Number(v) + 1)).replace(/(mode="(?:idle|iowait)"\} )(\S+)/g, (_, l, v) => l + (Number(v) + 5));
  expect(parseProbe(later, 2000, first.counter).reading.cpuCores).toBeCloseTo(0.5, 5);
  // old systems list "/" twice
  const twice = text.replace(/^node_filesystem_size_bytes.*mountpoint="\/"\} .*$/m, (l) => `${l}\n${l.replace(/fstype="\w+"/, 'fstype="rootfs"')}`);
  expect(parseProbe(twice, 0).reading.diskBytes).toBe(first.reading.diskBytes!);
});

test('the number of cores is asked once, next to the Netdata metrics', async () => {
  const asked: string[] = [];
  using server = Bun.serve({
    port: 0,
    fetch(req) {
      const { pathname, search } = new URL(req.url);
      asked.push(pathname + search);
      return pathname === '/netdata/api/v1/info' ? Response.json({ cores_total: '6' }) : new Response(fixture('netdata-2.13.json'));
    },
  });
  const probe = new ResourceProbe({ id: 'a', baseUrl: 'http://localhost', allowedHosts: [], probeUrl: `http://localhost:${server.port}/netdata/api/v1/allmetrics?format=json` }, ['localhost']);
  for (const t of [1, 2]) {
    probe.sample(t);
    await probe.finish();
    expect(probe.at(t)?.cpuCores).toBeCloseTo(6 * 0.4405, 2);
  }
  expect(asked).toEqual(['/netdata/api/v1/allmetrics?format=json', '/netdata/api/v1/info', '/netdata/api/v1/allmetrics?format=json']);
});

test('probe credentials require the exact registered HTTPS URL and site', () => {
  const site = { id: 'a', baseUrl: 'https://example.com', allowedHosts: [], probeUrl: 'https://example.com/metrics' };
  const allowed = ['example.com'];
  const secrets = { a: { url: site.probeUrl, token: 'test' } };
  expect(probeHeaders(site, allowed, secrets).get('Authorization')).toBe('Bearer test');
  expect(() => probeHeaders(site, [], secrets)).toThrow();
  for (const probeUrl of ['https://example.com/other', 'https://example.org', 'http://example.com/metrics', 'https://example.com/?key=x']) {
    expect(() => probeHeaders({ ...site, probeUrl }, allowed, secrets)).toThrow();
  }
});
