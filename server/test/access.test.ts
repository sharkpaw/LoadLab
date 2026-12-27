import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { authorize, canUseSite, currentAccess, SCOPES, withAccess, type Access } from '../src/lib/access';
import { AGENT_ENDPOINTS, ENDPOINTS, MCP_TOOLS } from '../src/lib/endpoints';
import { buildMcpServer } from '../src/mcp';
import { endpointKey, registerRoutes } from '../src/routes';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const key = (scope: Access['scope'], siteIds: string[] | null = null): Access => ({ id: 'k', name: 'key', scope, siteIds });

describe('scopes', () => {
  test('each scope includes the lower ones', () => {
    SCOPES.forEach((has, i) =>
      SCOPES.forEach((needs, j) => {
        const call = () => authorize(key(has), { scope: needs });
        if (i >= j) expect(call).not.toThrow();
        else expect(call).toThrow('scope');
      }),
    );
  });

  test('a missing rule is refused, for admins too', () => {
    expect(() => authorize(key('admin'), undefined)).toThrow('no access rule');
  });

  test('site-limited keys cannot use endpoints about every site', () => {
    expect(() => authorize(key('manage', [A]), { scope: 'read', allSites: true })).toThrow('limited to specific sites');
    withAccess(key('manage', [A]), () => {
      expect(canUseSite(A)).toBe(true);
      expect(canUseSite(B)).toBe(false);
    });
  });

  test('without a context there is no access', () => {
    expect(() => currentAccess()).toThrow('No access context');
  });
});

describe('endpoint table', () => {
  test('matches the registered routes exactly', async () => {
    const app = Fastify();
    const routes = new Set<string>();
    app.addHook('onRoute', (r) => {
      for (const m of [r.method].flat()) routes.add(endpointKey(m, r.url));
    });
    registerRoutes(app);
    await app.ready();
    // these answer without requireAuth: Better Auth has its own rules, the health endpoints tell nothing
    const open = [...routes].filter((r) => /^\w+ (\/api\/auth\/\*|\/\.well-known\/\*|\/api\/(health|ready))$/.test(r));
    expect([...routes].filter((r) => !open.includes(r)).sort()).toEqual(Object.keys({ ...ENDPOINTS, ...AGENT_ENDPOINTS }).sort());
    // and nobody gets past them without signing in
    for (const r of Object.keys(ENDPOINTS)) {
      const [method, url] = r.split(' ');
      expect((await app.inject({ method: method as 'GET', url: url.replace(':id', A), headers: { authorization: 'Bearer ' } })).statusCode).toBe(401);
    }
    // an API key is no test server key
    for (const r of Object.keys(AGENT_ENDPOINTS).filter((k) => !AGENT_ENDPOINTS[k].open)) {
      const [method, url] = r.split(' ');
      for (const authorization of ['', 'Bearer ll_0123456789abcdef0123456789abcdef', 'Bearer lla_x']) {
        expect((await app.inject({ method: method as 'POST', url: url.replace(':id', A), headers: { authorization } })).statusCode).toBe(401);
      }
    }
    await app.close();
  });

  test('whatever changes data needs more than "read"', () => {
    const harmless = ['POST /api/workflows/validate', 'POST /api/plans/preview', 'POST /api/runs/:id/gate'];
    for (const [r, rule] of Object.entries(ENDPOINTS)) {
      if (!r.startsWith('GET ') && !harmless.includes(r)) expect([r, rule.scope]).not.toEqual([r, 'read']);
    }
    for (const r of Object.keys(ENDPOINTS).filter((k) => /users|tokens|(POST|PUT|DELETE).*test-servers/.test(k))) expect(ENDPOINTS[r]).toMatchObject({ scope: 'admin', allSites: true });
  });
});

describe('MCP tools', () => {
  const tools = (a: Access) => Object.keys((buildMcpServer(a) as any)._registeredTools).sort();

  test('every tool has a rule and clients only see what they may call', () => {
    expect(tools(key('admin'))).toEqual(Object.keys(MCP_TOOLS).sort());
    expect(tools(key('read'))).not.toContain('stop_run');
    expect(tools(key('run'))).toContain('start_test_plan');
    expect(tools(key('run'))).not.toContain('create_test_plan_draft');
    expect(tools(key('manage', [A]))).not.toContain('create_site');
    expect(tools(key('manage', [A]))).not.toContain('get_system_status');
  });
});
