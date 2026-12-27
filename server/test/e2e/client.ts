import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';

const env = createEnv({
  server: {
    BASE_URL: z.url().default('http://localhost:8080'),
    TARGET_URL: z.url().default('http://target'),
    ADMIN_EMAIL: z.string().default('admin@example.com'),
    ADMIN_PASSWORD: z.string().min(1),
    BROWSER_WORKER_REPLICAS: z.coerce.number().default(0),
  },
  runtimeEnv: process.env,
});
const BASE = env.BASE_URL.replace(/\/$/, '');
const TARGET = env.TARGET_URL;
const EMAIL = env.ADMIN_EMAIL;
const PASSWORD = env.ADMIN_PASSWORD;
export const browserWorkers = env.BROWSER_WORKER_REPLICAS;

let cookie = '';

async function call<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', origin: BASE, ...(cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = res.headers.getSetCookie();
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  const text = await res.text();
  let data: any = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  return { status: res.status, data };
}

/** A request with an API key only, without the signed-in session. */
export async function asKey(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : (text as any) };
}

/** Text answer of an MCP tool, the tool list without a name, or null if the key is refused. */
export async function mcpTool(token: string, name: string | null, args: unknown = {}) {
  const rpc = name ? { method: 'tools/call', params: { name, arguments: args } } : { method: 'tools/list', params: {} };
  const r = await asKey(token, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, ...rpc }, { accept: 'application/json, text/event-stream' });
  if (r.status === 401) return null;
  return name ? r.data.result.content[0].text : r.data.result.tools;
}

async function ok<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await call<T>(method, path, body);
  if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

async function waitRun(id: string, until: string[], timeoutSec = 180) {
  const end = Date.now() + timeoutSec * 1000;
  while (Date.now() < end) {
    const r = await ok(`GET`, `/api/runs/${id}`);
    if (until.includes(r.status)) return r;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`run ${id} did not reach ${until.join('/')} in ${timeoutSec}s`);
}

/** Starts something and waits until a worker has taken it, so that the queue is empty again. */
export async function begin(path: string, body: unknown = {}) {
  const r = await ok('POST', path, body);
  await waitRun(r.id, ['running', 'completed', 'failed', 'stopped']);
  return r;
}

export async function onlineWorkers(): Promise<number> {
  return (await ok('GET', '/api/system')).nodes.filter((n: any) => n.role === 'worker' && n.online).length;
}

export { BASE, TARGET, EMAIL, PASSWORD, ok, call, assert, waitRun };
