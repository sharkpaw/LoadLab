import { expect, test } from 'bun:test';
import { parseProbe, probeHeaders, resourceStats } from '../src/worker/probe';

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
