import { z } from 'zod';
import { EventsReplySchema, PairReplySchema, parseKey, PollReplySchema, type AgentMsg, type Report } from './protocol.js';

/** LoadLab answered, but refused. */
export class GatewayError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** The address of a LoadLab. The key travels with every request, so plain HTTP has to be allowed explicitly. */
export function serverUrl(raw: string, allowHttp = false): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`"${raw}" is not an address (example: https://loadlab.example.com)`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (local || allowHttp))) throw new Error('The address of LoadLab must start with https://');
  if (url.username || url.password || url.search || url.hash) throw new Error('Enter only the address of LoadLab, without a password or other parts');
  return url.origin + url.pathname.replace(/\/$/, '');
}

/** The connection to LoadLab: always from here to there. */
export class Link {
  readonly id: string;
  readonly publicKey: string;
  private readonly bearer: string;

  constructor(readonly server: string, key: string) {
    const k = parseKey(key);
    if (!k) throw new Error('This is not a test server key');
    this.id = k.id;
    this.bearer = k.bearer;
    this.publicKey = k.publicKey;
  }

  static async post<T>(server: string, path: string, body: unknown, schema: z.ZodType<T>, headers: Record<string, string> = {}, signal: AbortSignal = AbortSignal.timeout(15_000)): Promise<T> {
    // a redirect could send the key somewhere else
    const res = await fetch(server + path, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'user-agent': 'LoadLab-Test-Server', ...headers }, body: JSON.stringify(body), signal });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* not LoadLab, or a proxy in front of it */
    }
    if (!res.ok) {
      const error = (data as { error?: unknown } | null)?.error;
      // without our error format it is a proxy that speaks, which says nothing about the key
      throw new GatewayError(typeof error === 'string' ? res.status : 502, typeof error === 'string' ? error : `LoadLab answered ${res.status}`);
    }
    return schema.parse(data);
  }

  static pair = (server: string, code: string, report?: Partial<Report>) => Link.post(server, '/api/agent/pair', { code, report }, PairReplySchema);

  poll(body: { instance: string; report: Report; busy: string | null; wait: boolean; nonce: string }, signal: AbortSignal) {
    return Link.post(this.server, '/api/agent/poll', body, PollReplySchema, { authorization: `Bearer ${this.bearer}` }, signal);
  }

  events(runId: string, body: { instance: string; seq: number; messages: AgentMsg[] }) {
    return Link.post(this.server, `/api/agent/runs/${runId}/events`, body, EventsReplySchema, { authorization: `Bearer ${this.bearer}` });
  }
}
