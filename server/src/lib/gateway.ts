import crypto from 'node:crypto';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { type AgentBatch, type EventsBodySchema, type EventsReplySchema, type Job, ONLINE_SEC, type PairBodySchema, POLL_SEC, type PollBodySchema, type PollReplySchema, PROTOCOL, signJob } from '../agent/protocol.js';
import { runs, settings, sites, testServers } from '../db/schema.js';
import { canUseSite, currentAccess } from './access.js';
import { authEnv } from './auth.js';
import { config } from './config.js';
import { db } from './db.js';
import { HttpError } from './errors.js';
import { type Fanout, keys, redis } from './redis.js';
import { NewTestServerSchema, TestServerInputSchema } from './schemas.js';
import { isOutdated, ownScripts, testServerStates, type JobRecord, type TestServerRow, type TestServerState } from './test-servers.js';

// The door for test servers: they connect to us over HTTPS, never the other way round, and see neither Postgres nor
// Redis. They get compiled, signed tests and send measurements back; what they send only ever reaches the run they were
// given.

const PAIRING_MINUTES = 10;
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const secret = () => crypto.randomBytes(32).toString('base64url');

// ---------------------------------------------------------------------------
// Management
// ---------------------------------------------------------------------------

/** 16 letters and digits that are hard to mix up (80 random bits) */
function newCode() {
  const letters = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const code = [...crypto.randomBytes(16)].map((b) => letters[b % 32]).join('');
  return code.replace(/(.{4})(?=.)/g, '$1-');
}
const codeHash = (code: string) => sha256(code.toUpperCase().replace(/[^0-9A-Z]/g, ''));

async function view(s: TestServerState) {
  const [run] = s.job ? await db.select({ id: runs.id, name: runs.name, siteId: runs.siteId }).from(runs).where(eq(runs.id, s.job.runId)) : [];
  const { siteIds } = currentAccess();
  const r = s.report;
  const status = !s.keyHash ? 'waiting' : !s.online ? 'offline' : isOutdated(s) ? 'outdated' : s.job ? 'busy' : r.paused ? 'paused' : 'idle';
  return {
    id: s.id,
    name: s.name,
    kind: s.kind,
    location: s.location,
    labels: s.labels,
    status,
    online: s.online,
    pairingExpiresAt: s.pairExpiresAt,
    version: r.version ?? null,
    k6Version: r.k6Version ?? null,
    platform: r.platform ?? null,
    cores: r.cores ?? null,
    totalCores: r.totalCores ?? null,
    cpuPct: s.online ? (r.cpuPct ?? null) : null,
    memTotal: r.memTotal ?? null,
    memUsed: s.online ? (r.memUsed ?? null) : null,
    maxVus: r.maxVus ?? null,
    latencyMs: s.online ? (r.latencyMs ?? null) : null,
    // host names of other sites are nothing for a site-limited key
    hosts: siteIds ? [] : (r.hosts ?? []),
    run: run && canUseSite(run.siteId) ? { id: run.id, name: run.name } : null,
    lastSeenAt: s.lastSeenAt,
    createdAt: s.createdAt,
  };
}

export async function listTestServers() {
  return Promise.all((await testServerStates()).map(view));
}

async function stateOf(id: string): Promise<TestServerState> {
  const s = (await testServerStates()).find((x) => x.id === id.toLowerCase());
  if (!s) throw new HttpError(404, 'Test server not found');
  return s;
}

export const getTestServer = async (id: string) => view(await stateOf(id));

const pairing = () => {
  const code = newCode();
  return { code, values: { pairHash: codeHash(code), pairExpiresAt: new Date(Date.now() + PAIRING_MINUTES * 60_000) } };
};

/** What the new machine has to know besides its code */
const where = { publicUrl: config.publicUrl, image: config.testServerImage };

async function newKey(id: string) {
  const s = secret();
  const { publicKey } = await signingKey();
  return { key: `lla_${id}.${s}.${publicKey}`, keyHash: sha256(`lla_${id}.${s}`) };
}

export async function createTestServer(input: unknown) {
  const { issueKey, ...values } = NewTestServerSchema.parse(input);
  if ((await db.$count(testServers)) >= 500) throw new HttpError(409, 'There are already 500 test servers');
  const id = crypto.randomUUID();
  const p = issueKey ? null : pairing();
  const k = issueKey ? await newKey(id) : null;
  await db.insert(testServers).values({ id, ...values, ...p?.values, keyHash: k?.keyHash });
  return { ...(await getTestServer(id)), code: p?.code ?? null, key: k?.key ?? null, ...where };
}

export async function updateTestServer(id: string, input: unknown) {
  const cur = await stateOf(id);
  const values = TestServerInputSchema.parse({ ...cur, ...(input as object), kind: cur.kind });
  await db.update(testServers).set(values).where(eq(testServers.id, cur.id));
  return getTestServer(id);
}

/** A new one-time code for a machine that lost its key. The old key works until the code is used. */
export async function newPairing(id: string) {
  const cur = await stateOf(id);
  const p = pairing();
  await db.update(testServers).set(p.values).where(eq(testServers.id, cur.id));
  return { ...(await getTestServer(id)), code: p.code, key: null, ...where };
}

/** Takes the machine's current run away and tells the lead worker why. */
async function dropJob(id: string, reason: string) {
  const raw = await redis.getdel(keys.testServerJob(id));
  if (!raw) return;
  const { runId, shard } = JSON.parse(raw) as JobRecord;
  await push(runId, { k: 'gone', i: shard, reason });
}

export async function deleteTestServer(id: string) {
  const s = await stateOf(id);
  await db.delete(testServers).where(eq(testServers.id, s.id));
  await dropJob(s.id, `Test server "${s.name}" was removed`);
  await redis.del(keys.testServer(s.id), keys.testServerWanted(s.id));
  await redis.publish(keys.testServerWake, s.id);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

const SIGNING_KEY = 'testServerSigningKey';
interface StoredKey {
  publicKey: string;
  /** Encrypted with the auth secret */
  privateKey: string;
}
let loaded: { publicKey: string; privateKey: string } | undefined;

async function signingKey() {
  if (loaded) return loaded;
  const read = async () => (await db.select().from(settings).where(eq(settings.key, SIGNING_KEY)))[0]?.value as StoredKey | undefined;
  if (!(await read())) {
    const pair = crypto.generateKeyPairSync('ed25519');
    const value: StoredKey = {
      publicKey: pair.publicKey.export({ format: 'jwk' }).x!,
      privateKey: await symmetricEncrypt({ key: authEnv.BETTER_AUTH_SECRET, data: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string }),
    };
    // another API replica may be faster
    await db.insert(settings).values({ key: SIGNING_KEY, value }).onConflictDoNothing();
  }
  const stored = (await read())!;
  const privateKey = await symmetricDecrypt({ key: authEnv.BETTER_AUTH_SECRET, data: stored.privateKey }).catch(() => {
    throw new HttpError(500, 'The signing key for test servers cannot be read (was the auth secret changed?). Delete the setting "testServerSigningKey" and connect the test servers again');
  });
  return (loaded = { publicKey: stored.publicKey, privateKey });
}

// ---------------------------------------------------------------------------
// Requests of test servers
// ---------------------------------------------------------------------------

const push = (runId: string, m: AgentBatch) => redis.multi().rpush(keys.inbox(runId), JSON.stringify(m)).expire(keys.inbox(runId), 86400).exec();

export async function authenticate(authorization: string | undefined): Promise<TestServerRow> {
  const m = /^Bearer (lla_([0-9a-f-]{36})\.[A-Za-z0-9_-]{43})$/.exec(authorization ?? '');
  const [row] = m ? await db.select().from(testServers).where(eq(testServers.id, m[2])) : [];
  if (!row?.keyHash || !crypto.timingSafeEqual(Buffer.from(row.keyHash), Buffer.from(sha256(m![1])))) throw new HttpError(401, 'Unknown or revoked test server key');
  return row;
}

/** Swaps a one-time code for a key. */
export async function pair(body: z.infer<typeof PairBodySchema>, ip: string) {
  const tries = `loadlab:pairing:${ip}`;
  const [[, n]] = (await redis.multi().incr(tries).expire(tries, 60, 'NX').exec()) as [[null, number], unknown];
  if (n > 20) throw new HttpError(429, 'Too many attempts; wait a minute');
  const valid = and(eq(testServers.pairHash, codeHash(body.code)), gt(testServers.pairExpiresAt, sql`now()`));
  const [found] = await db.select({ id: testServers.id }).from(testServers).where(valid);
  const k = found && (await newKey(found.id));
  // the condition again: two requests with the same code get only one key
  const [row] = k ? await db.update(testServers).set({ keyHash: k.keyHash, pairHash: null, pairExpiresAt: null, info: body.report ?? {} }).where(valid).returning() : [];
  if (!row) throw new HttpError(401, 'This pairing code is wrong, was already used or has expired');
  await dropJob(row.id, `Test server "${row.name}" was connected again`);
  return { key: k!.key, name: row.name };
}

/** Stores what the machine says about itself. The key's lifetime is what "online" means. */
async function saveReport(row: TestServerRow, report: z.infer<typeof PollBodySchema>['report']) {
  await redis.set(keys.testServer(row.id), JSON.stringify(report), 'EX', ONLINE_SEC);
  if (!row.lastSeenAt || Date.now() - row.lastSeenAt.getTime() > 60_000) {
    await db.update(testServers).set({ lastSeenAt: new Date(), info: report }).where(eq(testServers.id, row.id));
  }
}

/** The run this machine was reserved for, signed for exactly this request; null if there is none (yet). */
async function jobFor(row: TestServerRow, body: z.infer<typeof PollBodySchema>): Promise<{ payload: string; signature: string } | null> {
  const raw = await redis.get(keys.testServerJob(row.id));
  if (!raw) return null;
  const { runId, shard } = JSON.parse(raw) as JobRecord;
  if (body.busy === runId) return null;
  const [found] = await db.select({ run: runs, siteName: sites.name }).from(runs).innerJoin(sites, eq(sites.id, runs.siteId)).where(eq(runs.id, runId));
  // reserved, but the lead worker has not taken the run yet
  if (!found || found.run.status === 'queued') return null;
  const owner = keys.testServerOwner(row.id, runId);
  if ((await redis.set(owner, body.instance, 'EX', 86400, 'NX')) !== 'OK' && (await redis.get(owner)) !== body.instance) {
    await dropJob(row.id, `Test server "${row.name}" was restarted during the test`);
    return null;
  }
  if (found.run.status !== 'starting') return null;
  const job: Job = {
    protocol: PROTOCOL,
    testServerId: row.id,
    nonce: body.nonce,
    scripts: ownScripts(),
    runId,
    name: found.run.name,
    siteName: found.siteName,
    shard,
    shards: found.run.shards,
    config: found.run.config,
  };
  const payload = JSON.stringify(job);
  return { payload, signature: signJob(payload, (await signingKey()).privateKey) };
}

/** Answers at once if there is work or other news, otherwise after up to POLL_SEC seconds. */
export async function poll(row: TestServerRow, body: z.infer<typeof PollBodySchema>, fanout: Fanout, closed: Promise<void>): Promise<z.infer<typeof PollReplySchema>> {
  await saveReport(row, body.report);
  // paused at the moment the run was on its way: better an answer than a run that waits for it
  if (!body.busy && body.report.paused) await dropJob(row.id, `Test server "${row.name}" is paused by its owner`);
  let job: Awaited<ReturnType<typeof jobFor>> = null;
  if (!body.busy && !body.report.paused) {
    const end = Date.now() + (body.wait ? POLL_SEC * 1000 : 0);
    let news = false;
    let wake = () => {};
    const stop = () => {
      news = true;
      wake();
    };
    void closed.then(stop);
    const off = await fanout.on(keys.testServerWake, (id) => id === row.id && stop());
    try {
      while (!(job = await jobFor(row, body)) && !news && Date.now() < end) {
        // looks again now and then, in case a message got lost
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(5000, Math.max(1, end - Date.now())));
          wake = () => (clearTimeout(timer), resolve());
        });
        // removed while it was waiting
        if (!(await db.$count(testServers, and(eq(testServers.id, row.id), eq(testServers.keyHash, row.keyHash!))))) throw new HttpError(401, 'Unknown or revoked test server key');
      }
    } finally {
      await off();
    }
  }
  const wanted = Object.entries(await redis.hgetall(keys.testServerWanted(row.id))).map(([host, site]) => ({ host, site }));
  return { name: row.name, job, wanted };
}

/** Measurements of a running test. 410 tells the machine that the run is over or no longer its own. */
export async function events(row: TestServerRow, runId: string, body: z.infer<typeof EventsBodySchema>): Promise<z.infer<typeof EventsReplySchema>> {
  const [raw, owner] = await redis.mget(keys.testServerJob(row.id), keys.testServerOwner(row.id, runId));
  const job = raw ? (JSON.parse(raw) as JobRecord) : null;
  if (job?.runId !== runId || owner !== body.instance) throw new HttpError(410, 'This run is over');
  if ((await redis.llen(keys.inbox(runId))) > 5000) throw new HttpError(429, 'The run cannot keep up; try again');
  await push(runId, { k: 'batch', i: job.shard, seq: body.seq, msgs: body.messages });
  const [[, stop], [, go]] = (await redis.multi().get(keys.signal(runId)).get(keys.go(runId)).expire(keys.testServer(row.id), ONLINE_SEC).exec()) as [[null, string | null], [null, string | null], unknown];
  return { stop: go === 'abort' ? 'kill' : (stop as 'stop' | 'kill' | null), goIn: go && go !== 'abort' ? Number(go) - Date.now() : null };
}
