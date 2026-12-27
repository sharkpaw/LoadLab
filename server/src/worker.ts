import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { config, env } from './lib/config.js';
import { and, asc, eq, gt, lte, or, sql } from 'drizzle-orm';
import { db, migrate, waitForDb } from './lib/db.js';
import { runs, sites } from './db/schema.js';
import { effectiveSafety, startRefusal } from './lib/safety.js';
import { createRedis, keys, redis, signal } from './lib/redis.js';
import { startReporter } from './lib/sysinfo.js';
import { pick, testServerStates, type TestServerState } from './lib/test-servers.js';
import { claimNext, releaseTestServer, reserveTestServers } from './worker/queue.js';
import { sleep } from './worker/shard.js';
import { abandon, active, helpRun, leadRun, remote, reportShardCrash, type RunRow } from './worker/executor.js';

const workerId = env.WORKER_ID ?? `worker-${os.hostname()}-${process.pid}`;
let shuttingDown = false;
let k6Version = 'unknown';
/** Chromium is installed (the -browser image), so this worker can run browser workflows */
const hasBrowser = existsSync(config.browserPath);

const runColumns = { siteId: runs.siteId, id: runs.id, name: runs.name, kind: runs.kind, status: runs.status, config: runs.config, shards: runs.shards, testServerCount: runs.testServerCount, browser: runs.browser };
const withoutTestServers = <T extends object>(run: T) => ({ ...run, testServers: [] });

/** Workers whose heartbeat says they're free (this one included); `browser` counts only those with Chromium. */
async function idleWorkers(): Promise<{ all: number; browser: number }> {
  const found: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', keys.workerHb('*'), 'COUNT', 200);
    cursor = next;
    found.push(...batch);
  } while (cursor !== '0');
  const values = found.length ? await redis.mget(...found) : [];
  let all = 0;
  let browser = 0;
  for (const v of values) {
    try {
      const hb = v === null ? null : JSON.parse(v);
      if (hb?.activeRun !== null) continue;
      all++;
      if (hb.browser) browser++;
    } catch {
      /* malformed heartbeat */
    }
  }
  return { all: Math.max(1, all), browser: hasBrowser ? Math.max(1, browser) : browser };
}

/**
 * Locks and claims the oldest queued run; multiple workers can't take the same run (SKIP LOCKED).
 * A distributed run is only taken once enough workers are free, so it waits in the queue instead of
 * holding a worker while the others finish.
 */
async function claim(): Promise<RunRow | null> {
  const idle = await idleWorkers();
  // a worker without Chromium leaves browser runs to the ones that have it
  const fits = hasBrowser
    ? or(and(eq(runs.browser, false), lte(runs.shards, idle.all)), and(eq(runs.browser, true), lte(runs.shards, idle.browser)))
    : and(eq(runs.browser, false), lte(runs.shards, idle.all));
  // one that also needs a test server has more to wait for, so it goes first when everything it needs is free
  const shared = await claimWithTestServers(idle.all);
  if (shared) return shared;
  const [r] = await claimNext(db, workerId, and(eq(runs.testServerCount, 0), fits)).returning(runColumns);
  return r ? withoutTestServers(r) : null;
}

/**
 * Takes the oldest queued run whose test servers are all free, and reserves them. `idle` is the number of free workers
 * of this server; null looks for runs that need none of them, which this worker only collects.
 */
async function claimWithTestServers(idle: number | null): Promise<RunRow | null> {
  const queued = await db
    .select({ id: runs.id, config: runs.config, shards: runs.shards, count: runs.testServerCount, ids: runs.testServerIds, label: runs.testServerLabel })
    .from(runs)
    .where(and(eq(runs.status, 'queued'), gt(runs.testServerCount, 0), idle === null ? eq(runs.shards, runs.testServerCount) : and(gt(runs.shards, runs.testServerCount), lte(sql`${runs.shards} - ${runs.testServerCount}`, idle))))
    .orderBy(asc(runs.createdAt))
    .limit(20);
  if (!queued.length) return null;
  const states: TestServerState[] = await testServerStates();
  for (const q of queued) {
    if (!q.label && q.ids.some((id) => !states.some((s) => s.id === id))) {
      const [gone] = await claimNext(db, workerId, eq(runs.id, q.id)).returning({ id: runs.id });
      if (gone) await cancelRun(q, 'A chosen test server was removed');
      continue;
    }
    const { servers } = pick(states, { ids: q.ids, label: q.label ?? undefined, count: q.count }, q.config);
    if (!servers || !(await reserveTestServers(servers.map((s) => s.id), q.id, q.shards - q.count))) continue;
    const [run] = await claimNext(db, workerId, eq(runs.id, q.id)).returning(runColumns);
    if (run) {
      if (q.label) await db.update(runs).set({ testServerIds: servers.map((s) => s.id) }).where(eq(runs.id, run.id));
      for (const s of servers) await redis.publish(keys.testServerWake, s.id);
      return { ...run, testServers: servers.map(({ id, name, kind, location }) => ({ id, name, kind, location })) };
    }
    for (const s of servers) await releaseTestServer(s.id, q.id);
  }
  return null;
}

/** The limits may have changed, or the allowed hours may have ended, while the run waited in the queue. */
async function refusal(run: RunRow): Promise<string | null> {
  const [site] = await db.select({ production: sites.production, safety: sites.safety }).from(sites).where(eq(sites.id, run.siteId));
  if (!site) return 'The site was deleted';
  const now = effectiveSafety(site);
  if (!isDeepStrictEqual(now, run.config.meta.safety ?? effectiveSafety({}))) return "The site's safety limits changed while this test was queued; start it again";
  return startRefusal(now, run.config.meta.estDurationSec);
}

async function cancelRun(run: Pick<RunRow, 'id' | 'shards'> & Partial<RunRow>, stopReason: string) {
  await db.update(runs).set({ status: 'canceled', finishedAt: new Date(), stopReason }).where(eq(runs.id, run.id));
  await redis.publish(keys.live(run.id), JSON.stringify({ type: 'status', data: { status: 'canceled', done: true } }));
  // a helper may already have taken a slot and wait for the start
  if (run.shards > 1) {
    await redis.set(keys.go(run.id), 'abort', 'EX', 86400);
    await signal(run.id, 'kill');
  }
  for (const s of run.testServers ?? []) await releaseTestServer(s.id, run.id);
}

/** Takes a free helper slot (shard 1..N-1) of a distributed run whose lead is waiting for workers. */
async function claimHelper(): Promise<{ run: RunRow; shard: number } | null> {
  const waiting = await db
    .select({ ...runColumns, workerId: runs.workerId })
    .from(runs)
    .where(and(eq(runs.status, 'starting'), gt(runs.shards, 1)))
    .orderBy(asc(runs.createdAt))
    .limit(10);
  for (const { workerId: leadId, ...run } of waiting) {
    if (leadId === workerId || (run.browser && !hasBrowser)) continue;
    for (let i = 1; i < run.shards - run.testServerCount; i++) {
      if ((await redis.set(keys.shard(run.id, i), workerId, 'EX', 86400, 'NX')) === 'OK') return { run: withoutTestServers(run), shard: i };
    }
  }
  return null;
}

/** Checks a claimed run once more and leads it to its end. */
async function lead(run: RunRow) {
  try {
    const reason = await refusal(run);
    if (reason) {
      console.log(`[worker] refused: ${run.id} (${reason})`);
      await cancelRun(run, reason);
      return;
    }
  } catch (err) {
    console.error('[worker] refused: cannot check the safety limits', (err as Error).message);
    await cancelRun(run, 'The safety limits could not be checked').catch(() => {});
    return;
  }
  const own = run.shards - run.testServerCount;
  if (own) await hb(run.id);
  // wake idle workers so they pick up the helper slots right away
  if (own > 1) await redis.lpush(keys.queueWake, ...Array(own - 1).fill(run.id)).catch(() => {});
  const where = [own && `${own} worker${own > 1 ? 's' : ''}`, ...run.testServers.map((s) => s.name)].filter(Boolean).join(', ');
  console.log(`[worker] starting: ${run.id} (${run.name}) on ${where}`);
  try {
    await leadRun(run, workerId);
  } catch (err) {
    console.error('[worker] run error', err);
    abandon(run.id);
    await db.update(runs).set({ status: 'failed', finishedAt: new Date(), error: (err as Error).message }).where(eq(runs.id, run.id)).catch(() => {});
    await redis.publish(keys.live(run.id), JSON.stringify({ type: 'status', data: { status: 'failed', done: true } })).catch(() => {});
    if (run.shards > 1 || run.testServerCount) await signal(run.id, 'kill').catch(() => {});
    for (const s of run.testServers) await releaseTestServer(s.id, run.id).catch(() => {});
  }
  if (own) await hb();
}

/** `busyWith` marks the worker busy right after a claim, before the next 5 s beat. */
async function hb(busyWith?: string) {
  try {
    await redis.set(keys.workerHb(workerId), JSON.stringify({ activeRun: busyWith ?? active?.id ?? null, browser: hasBrowser, at: Date.now() }), 'EX', 30);
    // the container health check looks at the age of this file
    writeFileSync(path.join(config.workDir, 'alive'), '');
  } catch {
    /* the next beat tries again */
  }
}

/** Leads runs that only test servers work on. That takes no CPU to speak of, so it goes on next to a test of this worker. */
async function collectRemoteRuns() {
  const blocking = createRedis();
  while (!shuttingDown) {
    try {
      const run = remote.size < 50 ? await claimWithTestServers(null) : null;
      if (run) {
        void lead(run);
        continue;
      }
    } catch (err) {
      console.error('[worker] claim error', (err as Error).message);
    }
    await blocking.blpop(keys.remoteWake, 3).catch(() => sleep(3000));
  }
}

async function main() {
  try {
    k6Version = execFileSync(config.k6Bin, ['version'], { encoding: 'utf8' }).trim().split('\n')[0];
  } catch (err) {
    console.error(`[worker] k6 not found (${config.k6Bin}). Set K6_BIN.`);
    process.exit(1);
  }
  await waitForDb();
  await migrate();
  console.log(`[worker] ${workerId} ready — ${k6Version}${hasBrowser ? ' + browser' : ''}`);

  mkdirSync(config.workDir, { recursive: true });
  await hb();
  setInterval(() => void hb(), 5000).unref();

  startReporter('worker', workerId, () => {
    const s = active?.sampler;
    return {
      k6Version,
      browser: hasBrowser,
      activeRun: active ? { id: active.id, name: active.name, startedAt: new Date(active.startedAt).toISOString() } : null,
      k6: s ? { maxCpuPct: Math.round(s.maxCpu), lastAvgCpuPct: s.samples ? Math.round(s.sumCpu / s.samples) : 0, maxRssBytes: s.maxRss } : null,
    };
  });

  void collectRemoteRuns();
  const blocking = createRedis();
  while (!shuttingDown) {
    let run: RunRow | null = null;
    let help: { run: RunRow; shard: number } | null = null;
    try {
      // helping a run that is waiting for workers comes before starting a new one
      help = await claimHelper();
      if (!help) run = await claim();
    } catch (err) {
      console.error('[worker] claim error', (err as Error).message);
      await sleep(3000);
      continue;
    }
    if (help) {
      const { run: r, shard } = help;
      await hb(r.id);
      console.log(`[worker] helping: ${r.id} (${r.name}) as worker ${shard + 1}/${r.shards}`);
      try {
        await helpRun(r, workerId, shard);
      } catch (err) {
        console.error('[worker] shard error', err);
        abandon(r.id);
        await reportShardCrash(r, shard, workerId, err as Error).catch(() => {});
      }
      await hb();
      continue;
    }
    if (run) {
      await lead(run);
      continue;
    }
    await blocking.blpop(keys.queueWake, 5).catch(() => null);
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[worker] shutting down…');
  for (const run of [active, ...remote]) run?.stop('stop', 'Worker shut down');
  const deadline = Date.now() + 60_000;
  while ((active || remote.size) && Date.now() < deadline) await sleep(500);
  await redis.del(keys.workerHb(workerId)).catch(() => {});
  await redis.hdel(keys.nodes, workerId).catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
