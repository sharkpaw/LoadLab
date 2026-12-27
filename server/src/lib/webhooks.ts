import crypto from 'node:crypto';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { and, asc, desc, eq, inArray, lt, lte, ne, or, sql } from 'drizzle-orm';
import { canUseSite, currentAccess } from './access.js';
import { authEnv } from './auth.js';
import { config } from './config.js';
import { db } from './db.js';
import { HttpError } from './errors.js';
import { evaluateGate, GateSchema } from './gate.js';
import { differentPlaces } from './origin.js';
import { checkWebhookUrl, postWebhook } from './outbound.js';
import { formatZodError, WebhookInputSchema, type WebhookEvent } from './schemas.js';
import { getSite } from './services.js';
import { runs, sites, webhookDeliveries, webhooks } from '../db/schema.js';

/** Everything but the secret, which is only shown when it is created. */
const webhookColumns = {
  id: webhooks.id,
  name: webhooks.name,
  url: webhooks.url,
  events: webhooks.events,
  siteId: webhooks.siteId,
  enabled: webhooks.enabled,
  createdAt: webhooks.createdAt,
  updatedAt: webhooks.updatedAt,
};

const newSecret = () => `whsec_${crypto.randomBytes(32).toString('base64')}`;
const encrypt = (data: string) => symmetricEncrypt({ key: authEnv.BETTER_AUTH_SECRET, data });

function parse(input: unknown) {
  const r = WebhookInputSchema.safeParse(input);
  if (!r.success) throw new HttpError(400, 'Invalid webhook', formatZodError(r.error));
  return r.data;
}

/** A webhook for all sites reports about every site, so a site-limited key can neither see nor create one. */
async function checkScope(siteId: string | null | undefined) {
  if (siteId) await getSite(siteId);
  else if (currentAccess().siteIds) throw new HttpError(403, 'This key is limited to specific sites; set siteId');
}

export async function listWebhooks() {
  const { siteIds } = currentAccess();
  return db.select(webhookColumns).from(webhooks).where(siteIds ? inArray(webhooks.siteId, siteIds) : undefined).orderBy(asc(webhooks.name));
}

export async function getWebhook(id: string) {
  const [r] = /^[0-9a-f-]{36}$/i.test(id) ? await db.select(webhookColumns).from(webhooks).where(eq(webhooks.id, id)) : [];
  if (!r || (r.siteId ? !canUseSite(r.siteId) : currentAccess().siteIds)) throw new HttpError(404, 'Webhook not found');
  return r;
}

export async function createWebhook(input: unknown) {
  const w = parse(input);
  await checkScope(w.siteId);
  await checkWebhookUrl(w.url);
  const secret = newSecret();
  const [r] = await db
    .insert(webhooks)
    .values({ ...w, siteId: w.siteId ?? null, secret: await encrypt(secret) })
    .returning(webhookColumns);
  return { ...r, secret };
}

export async function updateWebhook(id: string, input: unknown) {
  const cur = await getWebhook(id);
  const w = parse({ ...cur, ...(input as object) });
  await checkScope(w.siteId);
  // a webhook whose host is gone can still be turned off
  if (w.url !== cur.url) await checkWebhookUrl(w.url);
  const [r] = await db
    .update(webhooks)
    .set({ ...w, siteId: w.siteId ?? null, updatedAt: new Date() })
    .where(eq(webhooks.id, id))
    .returning(webhookColumns);
  return r;
}

export async function rotateWebhookSecret(id: string) {
  const w = await getWebhook(id);
  const secret = newSecret();
  await db.update(webhooks).set({ secret: await encrypt(secret), updatedAt: new Date() }).where(eq(webhooks.id, id));
  return { ...w, secret };
}

export async function deleteWebhook(id: string) {
  await getWebhook(id);
  await db.delete(webhooks).where(eq(webhooks.id, id));
  return { ok: true };
}

export async function webhookDeliveryList(id: string) {
  await getWebhook(id);
  return db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, id)).orderBy(desc(webhookDeliveries.createdAt)).limit(50);
}

/** Queues a "ping", so the receiver can be tried without a test run. */
export async function testWebhook(id: string) {
  const w = await getWebhook(id);
  const [r] = await db.insert(webhookDeliveries).values({ webhookId: w.id, event: 'ping', payload: { event: 'ping' } }).returning();
  return r;
}

// ---------------------------------------------------------------------------
// Events: read from the run rows, so every way a run can end is covered (worker, janitor, cancel, crash)
// ---------------------------------------------------------------------------

type RunRow = typeof runs.$inferSelect;
const ENDED: RunRow['status'][] = ['completed', 'stopped', 'failed', 'canceled'];
/** Values of runs.notified */
const NOTIFIED = { nothing: 0, started: 1, finished: 2 } as const;

/**
 * What a webhook tells about a run. Fields are picked one by one: error texts, logs, traces and warnings can contain parts of
 * a response, and must not leave this server.
 */
function describeRun(run: RunRow, siteName: string) {
  const s = run.summary;
  return {
    id: run.id,
    name: run.name,
    kind: run.kind,
    status: run.status,
    siteId: run.siteId,
    siteName,
    planId: run.planId,
    trigger: run.trigger,
    externalRef: run.externalRef,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    // a failed run's reason can quote k6's log
    stopReason: run.status === 'failed' ? null : run.stopReason,
    thresholdsPassed: run.thresholdsPassed,
    summary: s && {
      requests: s.requests ?? null,
      errorRate: s.errorRate ?? null,
      rpsAvg: s.rpsAvg ?? null,
      rpsPeak: s.rpsPeak ?? null,
      maxVus: s.maxVus ?? null,
      durationSec: s.durationSec ?? null,
      latencyMs: { p50: s.latency?.p50 ?? null, p95: s.latency?.p95 ?? null, p99: s.latency?.p99 ?? null },
    },
    url: `${config.publicUrl}/runs/${run.id}`,
  };
}

/** Compares a finished run with the site's baseline, if that is a run of the same plan. */
async function findRegression(run: RunRow) {
  if (run.status !== 'completed' || run.kind === 'debug' || !run.planId || run.isBaseline || !run.summary?.requests) return null;
  const [base] = await db
    .select({ id: runs.id, summary: runs.summary })
    .from(runs)
    .where(and(eq(runs.siteId, run.siteId), eq(runs.planId, run.planId), eq(runs.isBaseline, true), eq(runs.status, 'completed'), ne(runs.id, run.id)));
  if (!base?.summary?.requests || differentPlaces(base.summary, run.summary)) return null;
  // a site without a resource probe has no CPU or memory values; that is no regression
  const checks = evaluateGate(base.summary, run.summary, GateSchema.parse({})).checks.filter((c) => !c.passed && !c.missing);
  return checks.length ? { baselineId: base.id, checks: checks.map(({ key, reference, current, limit, delta }) => ({ key, reference, current, limit, delta })) } : null;
}

async function eventsOf(run: RunRow, siteName: string): Promise<{ event: WebhookEvent; payload: Record<string, unknown> }[]> {
  const out: { event: WebhookEvent; payload: Record<string, unknown> }[] = [];
  const add = (event: WebhookEvent, more: object = {}) => out.push({ event, payload: { event, run: describeRun(run, siteName), ...more } });
  if (run.notified === NOTIFIED.nothing && run.startedAt) add('run.started');
  if (!ENDED.includes(run.status)) return out;
  const leak = run.summary?.isolation;
  if (leak) add('run.isolation', { isolation: { target: leak.target, foreign: leak.foreign, flow: leak.flow, step: leak.step, method: leak.method } });
  add(run.status === 'failed' ? 'run.failed' : 'run.finished');
  const regression = await findRegression(run);
  if (regression) add('run.regression', { regression });
  return out;
}

async function queueEvents() {
  await db.transaction(async (tx) => {
    const changed = await tx
      .select({ run: runs, siteName: sites.name })
      .from(runs)
      .innerJoin(sites, eq(sites.id, runs.siteId))
      .where(and(lt(runs.notified, NOTIFIED.finished), or(inArray(runs.status, ENDED), and(eq(runs.notified, NOTIFIED.nothing), inArray(runs.status, ['running', 'stopping'])))))
      .orderBy(asc(runs.createdAt))
      .limit(50)
      // several API replicas share the work
      .for('update', { of: runs, skipLocked: true });
    if (!changed.length) return;
    const hooks = await tx.select().from(webhooks).where(eq(webhooks.enabled, true));
    for (const { run, siteName } of changed) {
      const receivers = hooks.filter((h) => !h.siteId || h.siteId === run.siteId);
      for (const { event, payload } of receivers.length ? await eventsOf(run, siteName) : []) {
        const to = receivers.filter((h) => h.events.includes(event));
        if (to.length) await tx.insert(webhookDeliveries).values(to.map((h) => ({ webhookId: h.id, runId: run.id, event, payload })));
      }
      await tx.update(runs).set({ notified: ENDED.includes(run.status) ? NOTIFIED.finished : NOTIFIED.started }).where(eq(runs.id, run.id));
    }
  });
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/** Waiting time before each new attempt, in seconds; after the last one the delivery has failed. */
export const RETRY_AFTER = [30, 120, 600, 3600, 3 * 3600, 6 * 3600, 12 * 3600];
/** An attempt that never reported back (crash) is repeated after this time. */
const LEASE_SEC = 60;

/** Signature of https://www.standardwebhooks.com, so receivers can use an existing library. */
export function signatureHeaders(secret: string, id: string, timestamp: number, body: string) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signature = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': `v1,${signature}` };
}

type Delivery = typeof webhookDeliveries.$inferSelect;

async function send(d: Delivery) {
  const [hook] = await db.select().from(webhooks).where(eq(webhooks.id, d.webhookId));
  if (!hook) return;
  let responseStatus: number | null = null;
  let error: string | null = null;
  if (!hook.enabled) error = 'The webhook is turned off';
  else {
    try {
      const secret = await symmetricDecrypt({ key: authEnv.BETTER_AUTH_SECRET, data: hook.secret }).catch(() => {
        throw new Error('The signing secret cannot be read (was the auth secret changed?); create a new one');
      });
      const body = JSON.stringify({ id: d.id, createdAt: d.createdAt, ...d.payload });
      responseStatus = await postWebhook(hook.url, body, {
        'Content-Type': 'application/json',
        'User-Agent': 'LoadLab-Webhook/1.0',
        ...signatureHeaders(secret, d.id, Math.floor(Date.now() / 1000), body),
      });
      if (responseStatus < 200 || responseStatus > 299) error = `The receiver answered ${responseStatus}`;
    } catch (err) {
      error = (err as Error).message.slice(0, 300);
    }
  }
  const wait = hook.enabled ? RETRY_AFTER[d.attempts - 1] : undefined;
  await db
    .update(webhookDeliveries)
    .set({
      status: !error ? 'delivered' : wait ? 'pending' : 'failed',
      responseStatus,
      error,
      nextAttemptAt: new Date(Date.now() + (wait ?? 0) * 1000),
      finishedAt: error && wait ? null : new Date(),
    })
    .where(eq(webhookDeliveries.id, d.id));
}

async function deliver() {
  const due = db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.status, 'pending'), lte(webhookDeliveries.nextAttemptAt, sql`now()`)))
    .orderBy(asc(webhookDeliveries.nextAttemptAt))
    .limit(20)
    .for('update', { skipLocked: true });
  const claimed = await db
    .update(webhookDeliveries)
    .set({ attempts: sql`${webhookDeliveries.attempts} + 1`, nextAttemptAt: sql`now() + make_interval(secs => ${LEASE_SEC})` })
    // ARRAY(…) runs the subquery once; with IN, Postgres may repeat it per row and lock more than the limit
    .where(sql`${webhookDeliveries.id} = ANY(ARRAY(${due}))`)
    .returning();
  await Promise.all(claimed.map(send));
}

let busy = false;

export async function webhookTick() {
  if (busy) return;
  busy = true;
  try {
    await queueEvents();
    await deliver();
  } finally {
    busy = false;
  }
}

/** Finished deliveries are only kept for looking up problems. */
export async function cleanupDeliveries() {
  await db.delete(webhookDeliveries).where(and(ne(webhookDeliveries.status, 'pending'), lt(webhookDeliveries.createdAt, sql`now() - interval '30 days'`)));
}
