import { describe, expect, test } from 'bun:test';
import { PROTOCOL } from '../src/agent/protocol';
import { compileRun } from '../src/lib/compiler';
import { hostOf } from '../src/lib/hosts';
import { comparisonWarnings, differentPlaces } from '../src/lib/origin';
import { RunOnSchema } from '../src/lib/schemas';
import { ownScripts, pick, type TestServerState, unfit } from '../src/lib/test-servers';

const ids = ['a', 'b', 'c'].map((c) => c.repeat(8) + '-1111-4111-8111-111111111111');
const state = (i: number, more: Partial<TestServerState> = {}, report: object = {}): TestServerState => ({
  id: ids[i], name: `Server ${i}`, kind: 'server', location: '', labels: ['eu'], keyHash: 'x', pairHash: null, pairExpiresAt: null, info: {}, lastSeenAt: null, createdAt: new Date(), online: true, job: null,
  report: { protocol: PROTOCOL, scripts: ownScripts(), version: '1.0.0', maxVus: 100, paused: false, hosts: [{ host: '*.example.com', private: false }], ...report },
  ...more,
});
const runner = (peakVus = 10, shards = 1, allowedHosts = ['shop.example.com']) => ({ allowedHosts, meta: { peakVus, shards } }) as any;

describe('which test servers can take a run', () => {
  test('says what is in the way', () => {
    expect(unfit(state(0), runner())).toBeNull();
    expect(unfit(state(0, { keyHash: null }), runner())).toContain('not been connected');
    expect(unfit(state(0, { online: false }), runner())).toContain('offline');
    expect(unfit(state(0, {}, { scripts: 'old' }), runner())).toContain('another LoadLab version');
    expect(unfit(state(0, {}, { protocol: PROTOCOL + 1 }), runner())).toContain('another LoadLab version');
    expect(unfit(state(0, {}, { paused: true }), runner())).toContain('paused');
    // two places share 201 users
    expect(unfit(state(0), runner(201, 2))).toContain('at most 100 users; its share of this test is 101');
    expect(unfit(state(0), runner(200, 2))).toBeNull();
    expect(unfit(state(0), runner(10, 1, ['shop.example.com', 'pay.example.org']))).toContain('has not approved these hosts: pay.example.org');
  });

  test('chosen ones have to be free, all of them', () => {
    const want = { ids: [ids[0], ids[1]], count: 2 };
    expect(pick([state(0), state(1)], want, runner()).servers?.map((s) => s.id)).toEqual([ids[0], ids[1]]);
    // busy is no problem, it only takes waiting
    expect(pick([state(0), state(1, { job: { runId: 'r', shard: 0 } })], want, runner())).toEqual({ servers: null, reasons: [] });
    expect(pick([state(0)], want, runner()).reasons).toEqual(['A chosen test server no longer exists; edit the plan']);
  });

  test('a label takes any free ones that fit', () => {
    const want = { ids: [], label: 'eu', count: 1 };
    const busy = { job: { runId: 'r', shard: 0 } };
    expect(pick([state(0, busy), state(1, { online: false }), state(2)], want, runner()).servers?.map((s) => s.id)).toEqual([ids[2]]);
    expect(pick([state(0, busy)], want, runner())).toEqual({ servers: null, reasons: [] });
    const none = pick([state(0, { labels: [] }), state(1, { online: false })], want, runner());
    expect(none.reasons).toEqual(['This test needs 1 test servers with the label "eu", but only 0 can take it', 'Test server "Server 1" is offline']);
  });
});

const WF = '11111111-1111-4111-8111-111111111111';
const site = { id: 's', name: 'Shop', baseUrl: 'https://shop.example.com', allowedHosts: [], headers: {}, variables: {}, datasets: {} };
const compile = (options: object, definition: object = { steps: [{ type: 'request', name: 'x', url: '/' }] }, safety?: object, profile: object = { kind: 'constant_vus', vus: 10, duration: 60 }) =>
  compileRun({ ...site, safety } as any, { flows: [{ workflowId: WF }], profile, options }, async (id) => ({ id, name: 'Flow', status: 'active', definition }) as any);
const problems = (p: Promise<unknown>) => p.then(() => [], (e) => e.errors as string[]);

describe('where a plan runs', () => {
  const shares = async (options: object) => {
    const { meta } = (await compile(options)).runner;
    return [meta.shards - meta.testServers, meta.testServers];
  };
  test('counts the places', async () => {
    expect(await shares({})).toEqual([1, 0]);
    expect(await shares({ workers: 3 })).toEqual([3, 0]);
    expect(await shares({ runOn: { loadlab: true } })).toEqual([1, 0]);
    expect(await shares({ workers: 3, runOn: { testServers: [ids[0]] } })).toEqual([0, 1]);
    expect(await shares({ workers: 2, runOn: { loadlab: true, testServers: [ids[0], ids[1]] } })).toEqual([2, 2]);
    expect(await shares({ runOn: { label: 'eu', count: 3 } })).toEqual([0, 3]);
  });

  test('a rate limit is divided between all places', async () => {
    const { runner } = await compile({ runOn: { loadlab: true, testServers: [ids[0]] } }, undefined, { maxRate: 9 });
    expect(runner.options.rps).toBe(4);
    expect(await problems(compile({ runOn: { testServers: [ids[0], ids[1]] } }, undefined, { maxRate: 1 }))).toContain("workers (2) cannot exceed this site's limit of 1 requests/s");
  });

  test('refuses what cannot work', async () => {
    expect((await problems(compile({ runOn: { testServers: [ids[0]] } }, { engine: 'browser', steps: [{ type: 'goto', name: 'x', url: '/' }] }))).join()).toContain('not on test servers');
    expect((await problems(compile({ runOn: { loadlab: true, testServers: [ids[0]] } }, undefined, undefined, { kind: 'debug' }))).join()).toContain('runs in one place');
    for (const bad of [{}, { loadlab: false }, { testServers: [] }, { testServers: [ids[0], ids[0]] }, { testServers: [ids[0]], label: 'eu' }, { label: 'a,b' }, { other: 1 }]) expect([bad, RunOnSchema.safeParse(bad).success]).toEqual([bad, false]);
  });
});

test('runs from different places are told apart', () => {
  const here = { origin: [{ kind: 'loadlab', id: null, name: 'LoadLab' }] };
  const mac = { origin: [{ kind: 'computer', id: ids[0], name: 'Mac' }], workers: [{ workerId: 'Mac', saturated: true }] };
  expect(differentPlaces(here, here)).toBeNull();
  // a run from before there were test servers
  expect(differentPlaces({}, here)).toBeNull();
  // a new name does not make it another machine
  expect(differentPlaces(mac, { origin: [{ ...mac.origin[0], name: 'Old Mac' }] })).toBeNull();
  expect(differentPlaces(here, mac)).toBe('LoadLab / Mac');
  expect(comparisonWarnings(here, here)).toEqual([]);
  const warnings = comparisonWarnings(here, mac);
  expect(warnings).toHaveLength(2);
  expect(warnings[1]).toContain('generator of B was at its limit (Mac)');
});

describe('hosts of an address', () => {
  test.each([
    ['https://shop.example.com/a', 'shop.example.com'],
    ['http://Shop.example.com:8080', 'shop.example.com'],
    ['http://shop.example.com:80@other.example.com/', 'other.example.com'],
    ['http://[::1]:8080/', '[::1]'],
    ['https://{{$randomItem regions}}.example.com/x', '{{$randomitem regions}}.example.com'],
    ['/cart', null],
  ])('%s', (url, host) => expect(hostOf(url)).toBe(host));
});
