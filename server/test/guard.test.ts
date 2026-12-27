import { beforeAll, describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import { privateRanges } from '../src/lib/addresses';
import { compileRun, type RunnerConfig } from '../src/lib/compiler';
import { unapproved } from '../src/lib/hosts';
import { guardHosts, openJob, parseHosts } from '../src/agent/guard';
import { serverUrl } from '../src/agent/link';
import { AgentMsgSchema, type Job, JobSchema, parseKey, PROTOCOL, signJob } from '../src/agent/protocol';

const WF = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const RUN = '33333333-3333-4333-8333-333333333333';
const site = { id: ID, name: 'Shop', baseUrl: 'https://shop.example.com', allowedHosts: ['*.cdn.example.com'], headers: { 'X-Test': '1' }, variables: { user: 'a' }, datasets: { users: [{ email: 'a@example.com', n: 1 }] } };
const steps = [
  { type: 'page', name: 'Home', url: '/', assets: true, extract: [{ var: 'link', from: 'html', selector: 'a', attr: 'href' }] },
  { type: 'group', name: 'Buy', repeat: { min: 1, max: 2 }, steps: [{ type: 'think', min: 1, max: 2 }, { type: 'request', name: 'Cart', method: 'POST', url: '/cart', body: { mode: 'json', content: { a: [1] } }, checks: [{ type: 'status', value: [200, 201] }] }] },
];
const load = async (id: string) => ({ id, name: 'Flow', status: 'active', definition: { steps } }) as any;

let config: RunnerConfig;
const keys = crypto.generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ format: 'jwk' }).x!;
const pem = keys.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
const expected = { publicKey, testServerId: ID, nonce: 'n'.repeat(32), scripts: 'abc' };
const job = (more: object = {}) => ({ protocol: PROTOCOL, testServerId: ID, nonce: expected.nonce, scripts: 'abc', runId: RUN, name: 'Plan', siteName: 'Shop', shard: 0, shards: 1, config, ...more }) as Job;
const seal = (j: object, key = pem) => {
  const payload = JSON.stringify(j);
  return { payload, signature: signJob(payload, key) };
};

beforeAll(async () => {
  config = (await compileRun({ ...site, production: false, safety: { maxRate: 20, allowedWrites: [{ method: 'POST', path: '/cart' }], safeMethodsOnly: true, hours: { timeZone: 'UTC', start: '01:00', end: '05:00' } } }, { flows: [{ workflowId: WF }], profile: { kind: 'constant_rate', rate: 2, duration: 60 }, thresholds: { p95Ms: 500, errorRate: 0.01 }, options: { runOn: { testServers: [ID] } } }, load)).runner;
});

describe('jobs', () => {
  test('a compiled plan passes unchanged', async () => {
    // JSON drops undefined fields on the way
    expect(openJob(seal(job()), expected).config).toEqual(JSON.parse(JSON.stringify(config)));
    for (const profile of [{ kind: 'smoke' }, { kind: 'debug' }, { kind: 'stress', vus: 8 }, { kind: 'breakpoint', maxRate: 50 }]) {
      const { runner } = await compileRun(site, { flows: [{ workflowId: WF }], profile, autoStop: { enabled: true, p95Ms: 100 }, options: { runOn: { testServers: [ID] } } }, load);
      expect(JobSchema.safeParse(job({ config: runner })).error?.issues ?? []).toEqual([]);
    }
  });

  test('only the paired LoadLab can send one, and only as an answer to this request', () => {
    const other = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
    expect(() => openJob(seal(job(), other), expected)).toThrow('not signed');
    const sealed = seal(job());
    expect(() => openJob({ ...sealed, payload: sealed.payload.replace('shop.example.com', 'evil.example.com') }, expected)).toThrow('not signed');
    expect(() => openJob(sealed, { ...expected, nonce: 'm'.repeat(32) })).toThrow('another machine or request');
    expect(() => openJob(sealed, { ...expected, testServerId: WF })).toThrow('another machine or request');
    expect(() => openJob(sealed, { ...expected, scripts: 'other' })).toThrow('another version');
  });

  test('nothing beyond a compiled test is accepted, signed or not', () => {
    const refused = (change: (c: any) => void) => {
      const c = structuredClone(config);
      change(c);
      expect(() => openJob(seal(job({ config: c })), expected)).toThrow('not allowed here');
    };
    refused((c) => (c.options.hosts = { 'shop.example.com': '127.0.0.1' }));
    refused((c) => (c.options.blacklistIPs = []));
    refused((c) => (c.options.ext = { cloud: {} }));
    refused((c) => (c.options.scenarios.main.exec = 'other'));
    refused((c) => (c.options.scenarios.main.env = { A: '1' }));
    refused((c) => (c.options.scenarios.second = c.options.scenarios.main));
    refused((c) => (c.script = 'import exec from "k6/execution"'));
    refused((c) => (c.flows[0].engine = 'browser'));
    refused((c) => (c.baseUrl = 'file:///etc/passwd'));
    expect(() => openJob(seal(job({ command: 'ls' })), expected)).toThrow('not allowed here');
  });
});

describe('hosts of this machine', () => {
  const names: Record<string, string[]> = { 'shop.example.com': ['8.8.8.8'], 'intranet.example.com': ['10.1.2.3', '8.8.4.4'], localhost: ['127.0.0.1', '::1'], 'meta.example.com': ['169.254.169.254'] };
  const resolve = async (h: string) => names[h] ?? [];
  const check = (hosts: string[], approved: string, own = '') =>
    guardHosts({ allowedHosts: hosts, targets: [], baseUrl: `http://${hosts[0]}` }, [...parseHosts(approved, false), ...parseHosts(own, true)], resolve).then((r) => r.blacklistIPs, (e: Error) => e.message);

  test('approval covers a host, a domain with its subdomains, or everything public', () => {
    const list = (s: string) => parseHosts(s, false);
    expect(unapproved(['shop.example.com', '*.cdn.example.com'], list('shop.example.com'))).toEqual(['*.cdn.example.com']);
    expect(unapproved(['shop.example.com', '*.cdn.example.com', 'example.com'], list('*.example.com'))).toEqual([]);
    expect(unapproved(['notexample.com', 'example.com.evil.org', '*.com'], list('*.example.com'))).toEqual(['notexample.com', 'example.com.evil.org', '*.com']);
    expect(unapproved(['a.example.org'], list('*'))).toEqual([]);
    expect(() => list('http://shop.example.com')).toThrow('not a host name');
  });

  test('private addresses need their own approval, link-local ones are never allowed', async () => {
    expect(await check(['shop.example.com'], 'shop.example.com')).toEqual(privateRanges());
    expect(await check(['shop.example.com'], '')).toContain('not approved');
    expect(await check(['localhost'], '*')).toContain('private network');
    expect(await check(['intranet.example.com'], 'intranet.example.com')).toContain('private network');
    expect(await check(['meta.example.com'], '*', 'meta.example.com')).toContain('link-local');
    expect(await check(['gone.example.com'], '*')).toContain('cannot be found');
    const ranges = (await check(['intranet.example.com'], '', 'intranet.example.com')) as string[];
    expect(ranges).toEqual(privateRanges(['10.1.2.3']));
  });

  test('the blocked ranges leave out exactly the approved addresses', () => {
    const inside = (ip: string, ranges: string[]) => {
      const bits = (s: string) => s.split('.').reduce((n, p) => n * 256 + Number(p), 0);
      return ranges.filter((r) => !r.includes(':')).some((r) => {
        const [base, prefix] = r.split('/');
        const size = 2 ** (32 - Number(prefix));
        return bits(ip) >= bits(base) && bits(ip) < bits(base) + size;
      });
    };
    const ranges = privateRanges(['192.168.1.10', '127.0.0.1', '::1', '::ffff:10.0.0.7']);
    for (const ip of ['192.168.1.10', '127.0.0.1', '10.0.0.7', '8.8.8.8', '172.32.0.1']) expect([ip, inside(ip, ranges)]).toEqual([ip, false]);
    for (const ip of ['192.168.1.9', '192.168.1.11', '192.168.0.0', '127.0.0.2', '10.0.0.6', '10.0.0.8', '10.255.255.255', '169.254.169.254', '172.16.0.1']) expect([ip, inside(ip, ranges)]).toEqual([ip, true]);
    expect(ranges).not.toContain('0:0:0:0:0:0:0:1/128');
    expect(ranges).toContain('0:0:0:0:0:0:0:0/128');
    expect(ranges).toContain('0:0:0:0:0:0:0:2/127');
  });
});

test('the key is only sent to https, or to this machine', () => {
  expect(serverUrl('https://loadlab.example.com/')).toBe('https://loadlab.example.com');
  expect(serverUrl('http://localhost:8080')).toBe('http://localhost:8080');
  expect(serverUrl('http://loadlab:8080', true)).toBe('http://loadlab:8080');
  for (const bad of ['http://loadlab.example.com', 'https://a:b@example.com', 'loadlab', 'https://example.com/?x']) expect(() => serverUrl(bad)).toThrow();
  const key = `lla_${ID}.${'s'.repeat(43)}.${publicKey}`;
  // the part that verifies LoadLab stays here
  expect(parseKey(key)).toEqual({ id: ID, bearer: `lla_${ID}.${'s'.repeat(43)}`, publicKey });
  expect(parseKey('lla_x')).toBeNull();
});

test('measurements with impossible values are refused, long texts are cut', () => {
  const slice = { t: 1, ts: 0, reqs: 1, fails: 0, iters: 1, bytesIn: 0, bytesOut: 0, dropped: 0, checksFail: 0, vus: 1, h: { b: [[3, 1]], n: 1, sum: 1, min: 1, max: 1 } };
  const ok = (s: object) => AgentMsgSchema.safeParse({ k: 'slices', cpu: null, slices: [{ ...slice, ...s }] }).success;
  expect(ok({})).toBe(true);
  for (const bad of [{ t: -1 }, { t: 1e9 }, { reqs: -5 }, { reqs: '1' }, { extra: 1 }, { h: { ...slice.h, b: [[-1, 1]] } }]) expect([bad, ok(bad)]).toEqual([bad, false]);
  expect(AgentMsgSchema.parse({ k: 'log', line: 'x'.repeat(5000) })).toEqual({ k: 'log', line: 'x'.repeat(2100) });
  expect(AgentMsgSchema.safeParse({ k: 'final', result: {} }).success).toBe(false);
});
