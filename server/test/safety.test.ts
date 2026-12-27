import { describe, expect, test } from 'bun:test';
import { overridesMethod, writeAllowed } from '../k6/safety.js';
import { CompileError, compileRun, type SiteRow, type WorkflowRow } from '../src/lib/compiler';
import { averageRequests, effectiveSafety, errorStop, minutesOpen, PRODUCTION_DEFAULTS, startRefusal } from '../src/lib/safety';
import { SafetySchema, type Safety, type Step } from '../src/lib/schemas';

const ID = '11111111-1111-4111-8111-111111111111';
const site = (safety: Safety = {}, more: Partial<SiteRow> = {}): SiteRow => ({
  id: ID, name: 'Shop', baseUrl: 'https://shop.example.com', allowedHosts: [], headers: {}, variables: {}, datasets: {}, production: true, safety, ...more,
});
const get: Step = { type: 'request', name: 'Open', method: 'GET', url: '/' };
const post = (url: string, more = {}): Step => ({ type: 'request', name: 'Send', method: 'POST', url, ...more }) as Step;

async function compile(s: SiteRow, profile: Record<string, unknown>, steps: Step[] = [get], more: Record<string, unknown> = {}, engine?: 'browser') {
  const wf: WorkflowRow = { id: ID, name: 'Flow', status: 'active', definition: { engine, steps } };
  try {
    return (await compileRun(s, { flows: [{ workflowId: ID }], profile, ...more }, async () => wf)).runner;
  } catch (e) {
    if (e instanceof CompileError) return e.errors.join('\n');
    throw e;
  }
}

describe('defaults', () => {
  test('a production site is limited unless a limit is lifted explicitly', () => {
    expect(effectiveSafety({ production: false })).toMatchObject({ maxRate: null, safeMethodsOnly: false, stopErrorRate: null });
    expect(effectiveSafety({ production: true })).toEqual(PRODUCTION_DEFAULTS);
    expect(effectiveSafety({ production: true, safety: { maxRate: null, maxVus: 50 } })).toEqual({ ...PRODUCTION_DEFAULTS, maxRate: null, maxVus: 50 });
  });

  test('unknown limits and time zones are refused', () => {
    expect(SafetySchema.safeParse({ maxRps: 3 }).success).toBe(false);
    expect(SafetySchema.safeParse({ hours: { timeZone: 'Mars/Base', start: '01:00', end: '05:00' } }).success).toBe(false);
    expect(SafetySchema.safeParse({ hours: { timeZone: 'UTC', start: '01:00', end: '01:00' } }).success).toBe(false);
    expect(SafetySchema.safeParse({ allowedWrites: [{ method: 'POST', path: 'login' }] }).success).toBe(false);
  });
});

describe('compile', () => {
  test('caps users, rate and duration', async () => {
    expect(await compile(site(), { kind: 'constant_vus', vus: 11, duration: 60 })).toContain('at most 10 (requested: 11)');
    expect(await compile(site(), { kind: 'constant_vus', vus: 5, duration: 601 })).toContain('at most 600 s');
    expect(await compile(site(), { kind: 'constant_rate', rate: 11, duration: 60 })).toContain('at most 10 per second');
    expect(await compile(site(), { kind: 'breakpoint', maxRate: 5, stages: [{ duration: 60, target: 50 }] }, [get], { autoStop: { errorRate: 0.1 } })).toContain('requested: 50');
    // 6 iterations/s with two requests each
    expect(await compile(site(), { kind: 'constant_rate', rate: 6, duration: 60 }, [get, get])).toContain('about 12 requests/s');
    expect(await compile(site({ maxRate: null, maxVus: null }), { kind: 'constant_rate', rate: 60, duration: 60 })).toMatchObject({ meta: { peakVus: 1200 } });
  });

  test('k6 gets a hard request rate, shared by the workers', async () => {
    const one: any = await compile(site(), { kind: 'constant_vus', vus: 10, duration: 60 });
    expect(one.options.rps).toBe(10);
    expect(one.guard).toEqual({ safeMethodsOnly: true, allowedWrites: [] });
    const three: any = await compile(site(), { kind: 'constant_vus', vus: 10, duration: 60 }, [get], { options: { workers: 3 } });
    expect(three.options.rps * 3).toBeLessThanOrEqual(10);
    expect(await compile(site({ maxRate: 2 }), { kind: 'constant_vus', vus: 10, duration: 60 }, [get], { options: { workers: 3 } })).toContain('workers (3)');
    const free: any = await compile(site({}, { production: false }), { kind: 'constant_vus', vus: 10, duration: 60 });
    expect(free.options).not.toHaveProperty('rps');
    expect(free.guard).toBeNull();
  });

  test('refuses writes, except for the listed addresses', async () => {
    const smoke = { kind: 'smoke' };
    const login = { allowedWrites: [{ method: 'POST' as const, path: '/login' }] };
    expect(await compile(site(), smoke, [post('/login')])).toContain('POST requests are not allowed');
    expect(await compile(site(), smoke, [{ type: 'group', name: 'G', steps: [post('/orders')] }])).toContain('(G).steps[0] (Send)');
    expect(await compile(site(login), smoke, [post('/login')])).toBeObject();
    expect(await compile(site(login), smoke, [post('/orders')])).toContain('not allowed');
    // every target gets the request, so all of them have to match
    const targets = [{ name: 'A', baseUrl: 'https://shop.example.com/a', weight: 1, tag: 'x', variables: {} }];
    expect(await compile(site(login, { targets }), smoke, [post('/login')])).toContain('not allowed');
    expect(await compile(site({ allowedWrites: [...login.allowedWrites, { method: 'POST', path: '/*/login' }] }, { targets }), smoke, [post('/login')])).toBeObject();
    // a template is left to the check inside k6, but only if some exception could apply
    expect(await compile(site(login), smoke, [post('/{{page}}')])).toBeObject();
    expect(await compile(site(), smoke, [post('/{{page}}')])).toContain('not allowed');
    expect(await compile(site(), smoke, [{ ...get, headers: { 'X-HTTP-Method-Override': 'DELETE' } } as Step])).toContain('replace the request method');
    expect(await compile(site({}, { headers: { 'x-method-override': 'PUT' } }), smoke)).toContain('replace the request method');
  });

  test('no browser workflows where the rate or method is limited', async () => {
    const goto = [{ type: 'goto', name: 'Home', url: '/' }] as Step[];
    expect(await compile(site(), { kind: 'smoke' }, goto, {}, 'browser')).toContain('browser workflows');
    expect(await compile(site({ maxRate: null, safeMethodsOnly: false }), { kind: 'smoke' }, goto, {}, 'browser')).toBeObject();
  });

  test('counts requests by probability and repeats', () => {
    expect(averageRequests([get, { type: 'group', name: 'G', probability: 0.5, repeat: { min: 1, max: 3 }, steps: [get, { type: 'think', min: 1, max: 1 }] }])).toBe(2);
  });
});

describe('allowed writes', () => {
  const allowed = [{ method: 'POST', path: '/login' }, { method: 'POST', path: '/*/session?mode=api' }];
  const ok = (url: string, method = 'POST') => writeAllowed(method, `https://x.example.com${url}`, allowed);

  test('match the whole path and query', () => {
    expect(ok('/login')).toBe(true);
    expect(ok('/login#top')).toBe(true);
    expect(ok('/shop/session?mode=api')).toBe(true);
    for (const url of ['/login/', '/login?next=/orders', '/Login', '/api/login', '/a/b/session?mode=api', '/session?mode=api', '/shop/session', '']) expect([url, ok(url)]).toEqual([url, false]);
    expect(ok('/login', 'DELETE')).toBe(false);
  });

  test('do not match paths that a server could read differently', () => {
    for (const url of ['/orders/../login', '/%2e%2e/session?mode=api', '/../session?mode=api', '//login', '/a%2Fb/session?mode=api', '/a\\b/session?mode=api', '/login%0a', '/lo gin']) {
      expect([url, ok(url)]).toEqual([url, false]);
    }
  });

  test('special characters in a pattern are plain text', () => {
    expect(writeAllowed('POST', 'https://x.example.com/axb', [{ method: 'POST', path: '/a.b' }])).toBe(false);
  });

  test('method override headers', () => {
    for (const h of ['X-HTTP-Method-Override', 'x-http-method', 'X-Method-Override']) expect(overridesMethod({ [h]: 'DELETE' })).toBe(true);
    expect(overridesMethod({ 'X-Method': 'x', Accept: '*/*' })).toBe(false);
  });
});

describe('allowed hours', () => {
  const night = { timeZone: 'Europe/Istanbul', start: '22:00', end: '05:00', days: [5] };

  test('follow the time zone, the weekday and midnight', () => {
    // 2027-01-01 is a Friday; Istanbul is UTC+3
    expect(minutesOpen(night, new Date('2027-01-01T18:59:00Z'))).toBe(0);
    expect(minutesOpen(night, new Date('2027-01-01T19:00:00Z'))).toBe(420);
    expect(minutesOpen(night, new Date('2027-01-02T01:59:00Z'))).toBe(1);
    expect(minutesOpen(night, new Date('2027-01-02T02:00:00Z'))).toBe(0);
    // Friday 01:00 belongs to Thursday's window
    expect(minutesOpen(night, new Date('2026-12-31T22:00:00Z'))).toBe(0);
    expect(minutesOpen({ ...night, days: [7] }, new Date('2027-01-03T22:00:00Z'))).toBe(240);
  });

  test('a test has to fit in', () => {
    const s = effectiveSafety({ safety: { hours: { timeZone: 'UTC', start: '01:00', end: '02:00' } } });
    expect(startRefusal(s, 600, new Date('2027-01-01T00:59:59Z'))).toContain('may only be tested 01:00-02:00 UTC');
    expect(startRefusal(s, 600, new Date('2027-01-01T01:30:00Z'))).toBeNull();
    expect(startRefusal(s, 600, new Date('2027-01-01T01:50:30Z'))).toContain('run past');
    expect(startRefusal(effectiveSafety({}), 1e6)).toBeNull();
  });

  test('a test longer than the window never compiles', async () => {
    const s = site({ maxDurationSec: null, hours: { timeZone: 'UTC', start: '23:30', end: '00:30' } });
    expect(await compile(s, { kind: 'constant_vus', vus: 1, duration: 3601 })).toContain('longer than');
    expect(await compile(s, { kind: 'constant_vus', vus: 1, duration: 3600 })).toBeObject();
  });
});

test('the error limit needs enough requests and looks further back on slow tests', () => {
  const s = effectiveSafety({ production: true });
  const windows = (short: [number, number], long: [number, number] | null) => (sec: number) => {
    const w = sec === 10 ? short : long;
    return w && { rps: w[0], errRate: w[1] };
  };
  expect(errorStop(s, windows([5, 0.2], null))).toBe('Safety limit: error rate 20.00% > 5.00% (last 10s)');
  expect(errorStop(s, windows([5, 0.05], null))).toBeNull();
  expect(errorStop(s, windows([0.2, 1], null))).toBeNull();
  expect(errorStop(s, windows([0.2, 1], [0.2, 0.5]))).toContain('last 60s');
  expect(errorStop(effectiveSafety({}), windows([100, 1], [100, 1]))).toBeNull();
});
