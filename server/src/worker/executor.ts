import path from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { type AgentBatch, type AgentMsg, type InboxMsg, LOST_SEC, OWNER_STOPPED } from '../agent/protocol.js';
import { runMetrics, runs, sites, type testServers } from '../db/schema.js';
import type { RunnerConfig } from '../lib/compiler.js';
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { availableCores, type ProcSampler } from '../lib/proc.js';
import { createRedis, keys, redis, signal } from '../lib/redis.js';
import { effectiveSafety, errorStop, minutesOpen } from '../lib/safety.js';
import { Aggregator, Histo, round, sliceToWire, Timeline, type AggState, type Bucket, type Slice, type StepState, type WindowStats } from './aggregator.js';
import { ResourceProbe, resourceStats } from './probe.js';
import { releaseTestServer } from './queue.js';
import { type Isolation, K6Shard, type ShardMsg, type ShardResult, sleep, TOO_BUSY } from './shard.js';

export interface RunRow {
  siteId: string;
  id: string;
  name: string;
  kind: string;
  status: string;
  config: RunnerConfig;
  /** Machines the run is split across. The first ones are workers of this server, the last ones test servers. */
  shards: number;
  testServerCount: number;
  testServers: Pick<typeof testServers.$inferSelect, 'id' | 'name' | 'kind' | 'location'>[];
  /** Runs browser workflows (Chromium) */
  browser: boolean;
}

export interface ActiveRun {
  id: string;
  name: string;
  startedAt: number;
  sampler: ProcSampler | null;
  stop: (mode: 'stop' | 'kill', reason?: string) => void;
}

/** The run whose k6 process this worker is running */
export let active: ActiveRun | null = null;
/** Runs that only test servers work on; this worker collects their results */
export const remote = new Set<ActiveRun>();

/** After an unexpected error: ends the k6 process that may still run, and frees this worker. */
export function abandon(runId: string) {
  for (const r of [active, ...remote]) {
    if (r?.id !== runId) continue;
    r.stop('kill', 'Worker error');
    remote.delete(r);
    if (active === r) active = null;
  }
}

async function insertBuckets(runId: string, buckets: Bucket[]) {
  for (let i = 0; i < buckets.length; i += 500) {
    const rows = buckets.slice(i, i + 500).map((b) => ({
      runId,
      t: b.t,
      ts: new Date(b.ts),
      vus: b.vus,
      rps: b.rps,
      iters: b.iters,
      errRate: b.err_rate,
      avg: b.avg,
      p50: b.p50,
      p90: b.p90,
      p95: b.p95,
      p99: b.p99,
      max: b.max,
      bytesIn: b.bytes_in,
      bytesOut: b.bytes_out,
      dropped: b.dropped,
      checksFail: b.checks_fail,
      genCpu: b.gen_cpu,
      resource: b.resource,
    }));
    // a second is written again when a test server completes it after a lost connection
    const changed = ['vus', 'rps', 'iters', 'err_rate', 'avg', 'p50', 'p90', 'p95', 'p99', 'max', 'bytes_in', 'bytes_out', 'dropped', 'checks_fail'];
    await db
      .insert(runMetrics)
      .values(rows)
      .onConflictDoUpdate({
        target: [runMetrics.runId, runMetrics.t],
        set: Object.fromEntries(changed.map((c) => [c.replace(/_(\w)/g, (_, x) => x.toUpperCase()), sql.raw(`excluded.${c}`)])),
      });
  }
}

function publish(runId: string, type: string, data: unknown) {
  const msg = JSON.stringify({ type, data });
  redis.publish(keys.live(runId), msg).catch(() => {});
  if (type === 'metric') {
    redis.multi().rpush(keys.latest(runId), msg).ltrim(keys.latest(runId), -180, -1).expire(keys.latest(runId), 3600).exec().catch(() => {});
  }
}

function send(runId: string, m: ShardMsg) {
  return redis.multi().rpush(keys.inbox(runId), JSON.stringify(m)).expire(keys.inbox(runId), 86400).exec().catch(() => {});
}

/**
 * Chromium settings for browser runs. Every host outside the allowlist goes to a dead proxy, so pages can't
 * reach it (third-party scripts included); runner.js also blocks them with page.route and reports them.
 * no-sandbox: Chromium's sandbox needs user namespaces, which containers don't allow by default.
 */
export function browserEnv(allowedHosts: string[]): Record<string, string> {
  const loopback = allowedHosts.some((h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]');
  const bypass = [...allowedHosts, ...(loopback ? [] : ['<-loopback>'])].join(';');
  return {
    K6_BROWSER_EXECUTABLE_PATH: config.browserPath,
    K6_BROWSER_HEADLESS: 'true',
    K6_BROWSER_ARGS: ['no-sandbox', 'proxy-server=http://127.0.0.1:9', `proxy-bypass-list=${bypass}`].join(','),
  };
}

/** Tells the lead worker that this helper crashed outside k6 (so it doesn't wait for it). */
export async function reportShardCrash(run: RunRow, shard: number, workerId: string, err: Error) {
  const result: ShardResult = {
    shard,
    workerId,
    exitCode: null,
    failed: true,
    error: err.message,
    requests: 0,
    thresholds: [],
    iteration: null,
    generator: null,
    warnings: [],
    logs: [`[error] ${err.message}`],
  };
  await send(run.id, { k: 'final', i: shard, result });
}

const EMPTY_RESULT = { exitCode: null, requests: 0, thresholds: [], iteration: null, generator: null, warnings: [], logs: [] };

/**
 * k6 gets a paused start when several machines have to begin at the same moment, or when the site has a rate limit:
 * then the machine first has to show that it can keep it.
 */
const isLimited = (cfg: RunnerConfig) => !!cfg.options.rps;

function startK6(run: RunRow, shard: number, paused: boolean, on: Pick<K6ShardEvents, 'onSlice' | 'onLog' | 'onDebug' | 'onIsolation'>) {
  return K6Shard.start({
    config: run.config,
    shard,
    shards: run.shards,
    dir: path.join(config.workDir, run.shards > 1 ? `${run.id}-${shard}` : run.id),
    k6Bin: config.k6Bin,
    runnerPath: config.runnerPath,
    env: { ...process.env, ...(run.browser ? browserEnv(run.config.allowedHosts) : {}) },
    cores: availableCores(),
    paused,
    ...on,
  });
}
type K6ShardEvents = Parameters<typeof K6Shard.start>[0];

const rateReason = (peak: number, limit: unknown) => `Safety limit: the load generator sent ${peak} requests within one second (its limit is ${limit})`;

/** Stop requests for a run, from the API or its lead worker. */
async function onControl(runId: string, stop: (mode: 'stop' | 'kill') => void) {
  const ctl = createRedis();
  ctl.on('message', (_ch: string, msg: string) => {
    if (msg === 'stop' || msg === 'kill') stop(msg);
  });
  await ctl.subscribe(keys.control(runId));
  return () => ctl.quit().catch(() => {});
}

/**
 * Runs 1/N of the load (k6 execution segments) of a distributed run and sends the measurements to the lead worker,
 * which merges them. All k6 processes resume from a paused state at the same moment.
 */
export async function helpRun(run: RunRow, workerId: string, shard: number): Promise<void> {
  const outbox: Slice[] = [];
  const k6 = await startK6(run, shard, true, {
    onSlice: (s) => outbox.push(s),
    onLog: (line) => publish(run.id, 'log', `[worker ${shard + 1}/${run.shards}] ${line}`),
    onDebug: () => {},
    onIsolation: (event) => {
      publish(run.id, 'isolation', event);
      void signal(run.id, 'kill').catch(() => {});
    },
  });
  let stopped = false;
  let failure: string | null = null;
  const stop = (mode: 'stop' | 'kill') => {
    stopped = true;
    if (mode === 'kill') k6.kill();
    else k6.interrupt();
  };
  active = { id: run.id, name: run.name, startedAt: Date.now(), sampler: k6.sampler, stop };
  const unsubscribe = await onControl(run.id, stop);

  const t0 = Date.now();
  let goAt: number | null = null;
  let announced = false;
  while (!stopped && !k6.ended && Date.now() - t0 < 600_000) {
    if (!announced && (await k6.isPaused())) {
      if (isLimited(run.config) && !(await k6.isCalm())) {
        failure = `This worker is ${TOO_BUSY}`;
        break;
      }
      announced = true;
      await send(run.id, { k: 'ready', i: shard, w: workerId });
    }
    const go = await redis.get(keys.go(run.id));
    if (go === 'abort') break;
    if (go && announced) {
      goAt = Number(go);
      break;
    }
    await sleep(250);
  }
  if (goAt === null) k6.kill();
  else {
    if (!(await k6.resume(goAt))) {
      failure = `Worker ${workerId}: could not resume the paused k6 process`;
      k6.kill();
    }
    active.startedAt = goAt;
  }

  let tick = 0;
  const timer = setInterval(() => {
    tick++;
    const s = k6.sampler?.sample();
    k6.agg.flush();
    const peak = k6.overRate();
    if (peak && !stopped) {
      failure = rateReason(peak, run.config.options.rps);
      k6.interrupt();
    }
    if (outbox.length) send(run.id, { k: 'slices', i: shard, cpu: s ? round(s.cpu, 1) : null, slices: outbox.splice(0).map(sliceToWire) });
    if (tick % 2 === 0) send(run.id, { k: 'steps', i: shard, steps: k6.agg.stepsState() });
  }, 1000);

  const exitCode = await k6.exited;
  clearInterval(timer);
  await unsubscribe();
  if (outbox.length) await send(run.id, { k: 'slices', i: shard, cpu: null, slices: outbox.splice(0).map(sliceToWire) });
  const result = await k6.result(workerId, { stopped: stopped || goAt === null, failure });
  await send(run.id, { k: 'final', i: shard, result: { ...result, logs: result.logs.slice(-100), state: k6.agg.exportState() } });
  active = null;
  k6.cleanup();
  console.log(`[worker] ${run.id} shard ${shard + 1}/${run.shards} finished (k6 exit=${exitCode}, requests=${result.requests})`);
}

/**
 * Leads a run: owns its row, decides when it starts and stops, and merges the measurements of every machine into its
 * metrics and summary. Usually it also runs k6 itself; a run on test servers only is just collected here.
 */
export async function leadRun(run: RunRow, workerId: string): Promise<void> {
  const cfg = run.config;
  const n = Math.max(1, run.shards || 1);
  /** Shards on workers of this server; 0 is this one */
  const own = n - run.testServerCount;
  const servers = new Map(run.testServers.map((s, i) => [own + i, s]));
  const distributed = n > 1;
  /** Machines apart from this one take part */
  const shared = distributed || servers.size > 0;
  const paused = shared || isLimited(cfg);
  const who = (i: number) => (servers.has(i) ? `Test server "${servers.get(i)!.name}"` : `Worker ${helpers.get(i) ?? (i ? i + 1 : workerId)}`);

  // Only the lead samples, using the registered endpoint and both host lists.
  const [site] = await db.select({ id: sites.id, probeUrl: sites.probeUrl, allowedHosts: sites.allowedHosts, baseUrl: sites.baseUrl }).from(sites).where(eq(sites.id, run.siteId));
  const probe = site?.probeUrl ? new ResourceProbe({ ...site, probeUrl: site.probeUrl }, cfg.allowedHosts) : null;
  const pending = new Map<number, Bucket>();
  const timeline = new Timeline(
    n,
    (b) => {
      if (probe) b.resource = probe.at(b.t);
      pending.set(b.t, b);
      publish(run.id, 'metric', b);
    },
    servers.size ? LOST_SEC + 30 : 0,
  );
  const save = () => {
    const buckets = [...pending.values()];
    pending.clear();
    return insertBuckets(run.id, buckets).catch((e) => note(`[db] ${e.message}`));
  };
  const debug: unknown[] = [];
  const onDebug = (entry: Record<string, unknown>) => {
    if (debug.length >= 500) return;
    debug.push(entry);
    publish(run.id, 'debug', entry);
  };
  const onLog = (i: number, line: string) => publish(run.id, 'log', shared ? `[${servers.get(i)?.name ?? `worker ${i + 1}/${n}`}] ${line}` : line);
  let isolation: Isolation | undefined;
  const alarm = (event: Isolation) => {
    if (isolation) return;
    isolation = event;
    publish(run.id, 'isolation', event);
    if (shared) void signal(run.id, 'kill').catch(() => {});
  };

  const local = own ? await startK6(run, 0, paused, { onSlice: (s) => timeline.add(0, s), onLog: (l) => onLog(0, l), onDebug, onIsolation: alarm }) : null;
  const agg = local?.agg ?? new Aggregator(() => {});
  const notes: string[] = [];
  const note = (line: string) => (local?.logs ?? notes).push(line);

  type StopMode = 'user' | 'autostop' | 'safety' | 'timeout' | 'failure';
  let stopReason: string | null = null;
  let stopMode: StopMode | null = null;
  let killedAt: number | null = null;
  let over = false;
  const stop = (mode: 'stop' | 'kill', reason?: string, by: StopMode = 'user') => {
    if (over) return;
    if (!stopMode) {
      stopMode = by;
      stopReason = reason ?? (by === 'user' ? 'Stopped by user' : null);
      db.update(runs)
        .set({ status: 'stopping', stopReason })
        .where(and(eq(runs.id, run.id), inArray(runs.status, ['starting', 'running'])))
        .catch(() => {});
      publish(run.id, 'status', { status: 'stopping', stopReason });
      // the others follow the lead's decision
      if (shared) signal(run.id, mode).catch(() => {});
    }
    if (mode === 'kill') {
      killedAt ??= Date.now();
      local?.kill();
    } else local?.interrupt();
  };

  let startedAt = Date.now();
  const activeRun: ActiveRun = { id: run.id, name: run.name, startedAt, sampler: local?.sampler ?? null, stop: (m, r) => stop(m, r) };
  if (local) active = activeRun;
  else remote.add(activeRun);
  const unsubscribe = await onControl(run.id, (m) => stop(m));

  // --- what the other machines report ---
  const helpers = new Map<number, string>();
  const results = new Map<number, ShardResult>();
  const remoteSteps = new Map<number, StepState[]>();
  /** Everything a test server had counted when it was last heard, in case it does not come back */
  const states = new Map<number, AggState>();
  const ready = new Set<number>();
  const lastSeen = new Map<number, number>();
  const lastSeq = new Map<number, number>();
  const lost = new Set<number>();
  const maxT = cfg.meta.estDurationSec + 900;

  const finish = (i: number, result: ShardResult) => {
    // it ended on purpose, which is no failure of the run
    const by = result.failed && (result.error === OWNER_STOPPED ? 'user' : result.error?.startsWith('Safety limit:') ? 'safety' : null);
    if (by) {
      if (!stopMode) stop('stop', by === 'user' ? `${who(i)}: ${result.error}` : result.error!, by);
      result = { ...result, failed: false, error: null };
    }
    results.set(i, result);
    timeline.finish(i);
    const s = servers.get(i);
    if (s) void releaseTestServer(s.id, run.id).catch(() => {});
    if (result.failed && !stopMode) stop('stop', `${who(i)}: ${result.error ?? 'k6 exited'}`, 'failure');
  };
  const giveUp = (i: number, reason: string) => {
    if (results.has(i) || lost.has(i)) return;
    lost.add(i);
    timeline.finish(i, true);
    if (!stopMode) stop('stop', reason, 'failure');
  };
  const fromTestServer = (i: number, m: AgentMsg) => {
    if (m.k === 'ready') ready.add(i);
    else if (m.k === 'slices') {
      timeline.cpu[i] = m.cpu;
      // the clock over there may be wrong; the seconds since the common start are not
      for (const s of m.slices) if (s.t <= maxT) timeline.add(i, { ...s, ts: startedAt + s.t * 1000 });
    } else if (m.k === 'state') {
      states.set(i, m.state);
      remoteSteps.set(i, m.state.steps);
    } else if (m.k === 'log') onLog(i, m.line);
    else if (m.k === 'debug') onDebug(m.entry);
    else if (m.k === 'isolation') alarm(m.event);
    else finish(i, { ...m.result, shard: i, workerId: servers.get(i)!.name });
  };
  const handle = (m: InboxMsg) => {
    if (m.k === 'batch' || m.k === 'gone') return handleBatch(m);
    lastSeen.set(m.i, Date.now());
    if (m.k === 'ready') {
      ready.add(m.i);
      helpers.set(m.i, m.w);
    } else if (m.k === 'slices') {
      timeline.cpu[m.i] = m.cpu;
      for (const s of m.slices) timeline.add(m.i, s);
    } else if (m.k === 'steps') {
      remoteSteps.set(m.i, m.steps);
    } else if (m.k === 'final') {
      helpers.set(m.i, m.result.workerId);
      finish(m.i, m.result);
    }
  };
  const handleBatch = (m: AgentBatch) => {
    if (!servers.has(m.i) || lost.has(m.i)) return;
    if (m.k === 'gone') return giveUp(m.i, m.reason);
    lastSeen.set(m.i, Date.now());
    // sent again because the answer was lost
    if (m.seq <= (lastSeq.get(m.i) ?? 0)) return;
    lastSeq.set(m.i, m.seq);
    for (const msg of m.msgs) fromTestServer(m.i, msg);
  };
  let draining = false;
  const drain = async () => {
    if (draining || !shared) return;
    draining = true;
    try {
      const res = await redis.multi().lrange(keys.inbox(run.id), 0, -1).del(keys.inbox(run.id)).exec();
      for (const raw of (res?.[0]?.[1] as string[] | undefined) ?? []) {
        try {
          handle(JSON.parse(raw));
        } catch {
          /* malformed message */
        }
      }
    } catch {
      /* Redis hiccup: the messages stay in the list for the next drain */
    } finally {
      draining = false;
    }
  };
  /** The reservations end by themselves when this worker is gone. */
  const keepTestServers = () =>
    Promise.all(
      [...servers].filter(([i]) => !results.has(i) && !lost.has(i)).map(([, s]) => redis.multi().expire(keys.testServerJob(s.id), 90).expire(keys.testServerOwner(s.id, run.id), 86400).exec()),
    ).catch(() => {});

  // --- synchronized start ---
  let startError: string | null = null;
  let goAt: number | null = null;
  if (paused) {
    const t0 = Date.now();
    let last = '';
    for (let round = 0; ; round++) {
      if (stopMode) {
        startError = stopReason;
        break;
      }
      if (local?.ended) {
        startError = 'k6 exited before the test started';
        break;
      }
      await drain();
      if (round % 20 === 0) await keepTestServers();
      if (local && !ready.has(0) && (await local.isPaused())) {
        if (isLimited(cfg) && !(await local.isCalm())) {
          startError = `This worker is ${TOO_BUSY}`;
          break;
        }
        ready.add(0);
      }
      const taken = shared
        ? await redis.mget(...Array.from({ length: n }, (_, i) => (servers.has(i) ? keys.testServerOwner(servers.get(i)!.id, run.id) : keys.shard(run.id, i))))
        : [];
      const claimed = taken.filter((o, i) => o || (i === 0 && local)).length;
      const state = `${claimed}/${ready.size}`;
      if (shared && state !== last) {
        last = state;
        publish(run.id, 'status', { status: 'starting', workers: { total: n, claimed, ready: ready.size } });
      }
      if (ready.size === n) break;
      const waited = Date.now() - t0;
      if (shared && claimed < n && waited > 60_000) {
        const silent = [...servers].find(([i]) => !taken[i]);
        startError = silent ? `${who(silent[0])} did not answer within 60 s` : `Only ${claimed} of ${n} workers were free within 60 s`;
        break;
      }
      if (waited > 300_000) {
        startError = `Workers were not ready within 5 minutes (${ready.size} of ${n})`;
        break;
      }
      await sleep(500);
    }
    if (startError === null) {
      // test servers ask twice a second whether it starts
      goAt = Date.now() + (servers.size ? 2500 : shared ? 1000 : 0);
      if (shared) await redis.set(keys.go(run.id), String(goAt), 'EX', 86400);
    } else {
      if (shared) await redis.set(keys.go(run.id), 'abort', 'EX', 86400);
      if (!stopMode) stop('kill', startError, 'failure');
      if (shared) await signal(run.id, 'kill');
      killedAt ??= Date.now();
      local?.kill();
    }
  }
  if (goAt !== null) {
    startedAt = goAt;
    activeRun.startedAt = goAt;
    if (!local) {
      agg.startMs = goAt;
      await sleep(goAt - Date.now());
    } else if (!(await local.resume(goAt))) {
      stop('kill', `Worker ${workerId}: could not resume the paused k6 process`, 'failure');
    }
  }

  if (!paused || goAt !== null) {
    await db
      .update(runs)
      .set({ status: 'running', startedAt: new Date(startedAt), workerId })
      .where(and(eq(runs.id, run.id), eq(runs.status, 'starting')));
    publish(run.id, 'status', { status: 'running' });

    // a stop may have been requested before starting
    const [pre] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, run.id));
    if (pre?.status === 'stopping') stop('stop');
  }

  // --- auto-stop / capacity ---
  const as = cfg.meta.autoStop;
  let bestHealthy: (WindowStats & { t: number }) | null = null;
  let breach: (WindowStats & { t: number; reason: string }) | null = null;

  // Everybody sends data every second. A silent worker of this server is gone; a test server may only have lost its
  // connection and comes back with everything it measured meanwhile.
  let offline = '';
  const checkOthers = async () => {
    const silentFor = (i: number) => Date.now() - (lastSeen.get(i) ?? startedAt);
    for (const [i, w] of helpers) {
      if (results.has(i) || lost.has(i)) continue;
      if (silentFor(i) > 15_000 || !(await redis.exists(keys.workerHb(w)))) giveUp(i, `Worker ${w} stopped responding`);
    }
    const waiting = [...servers.keys()].filter((i) => !results.has(i) && !lost.has(i));
    for (const i of waiting) if (silentFor(i) > LOST_SEC * 1000) giveUp(i, `${who(i)} lost its connection for more than ${LOST_SEC} s`);
    const names = waiting.filter((i) => silentFor(i) > 8000 && !lost.has(i)).map((i) => servers.get(i)!.name);
    if (names.join() !== offline) {
      offline = names.join();
      publish(run.id, 'offline', names);
    }
    await keepTestServers();
  };

  // runs queued before an upgrade have no limits in their config
  const safety = cfg.meta.safety ?? effectiveSafety({});
  // k6 itself ends the load after the planned time; this only catches a k6 that does not
  const hardLimitMs = (cfg.meta.estDurationSec + (safety.maxDurationSec ? 60 : 600)) * 1000;
  if (probe) {
    agg.startMs ??= startedAt;
    probe.sample(0);
  }
  const loadRuns = () => (local && !local.ended) || [...servers.keys()].some((i) => !results.has(i) && !lost.has(i));
  let tick = 0;
  const timer = setInterval(() => {
    tick++;
    if (loadRuns()) probe?.sample(Math.round((Date.now() - startedAt) / 1000));
    if (local && !local.ended) {
      const s = local.sampler?.sample();
      timeline.cpu[0] = s ? round(s.cpu, 1) : null;
      local.agg.flush();
      const peak = local.overRate();
      if (peak && !stopMode) stop('stop', rateReason(peak, cfg.options.rps), 'safety');
    }
    if (Date.now() - startedAt > hardLimitMs && !stopMode) stop('stop', 'Maximum duration exceeded', 'timeout');
    void leadTick();
  }, 1000);

  // read what the others sent before merging, so their seconds aren't held back a tick
  async function leadTick() {
    await drain();
    timeline.flush();

    if (!stopMode && loadRuns()) {
      const reason = safety.hours && !minutesOpen(safety.hours) ? 'Safety limit: the allowed hours ended' : errorStop(safety, (s) => timeline.window(s));
      if (reason) stop('stop', reason, 'safety');
    }

    if (as.enabled && !stopMode && loadRuns()) {
      const w = timeline.window(as.windowSec);
      if (w && timeline.emitted.length >= as.graceSec + as.windowSec) {
        const t = timeline.emitted[timeline.emitted.length - 1].t;
        const p95Bad = as.p95Ms !== undefined && w.p95 !== null && w.p95 > as.p95Ms;
        const errBad = as.errorRate !== undefined && w.errRate > as.errorRate;
        if (p95Bad || errBad) {
          const ms = (v: number) => (v < 10 ? v.toFixed(2) : String(Math.round(v)));
          const reason = p95Bad
            ? `p95 ${ms(w.p95!)} ms > ${as.p95Ms} ms (last ${as.windowSec}s)`
            : `error rate ${(w.errRate * 100).toFixed(2)}% > ${(as.errorRate! * 100).toFixed(2)}% (last ${as.windowSec}s)`;
          breach = { ...w, t, reason };
          publish(run.id, 'breach', breach);
          stop('stop', `Threshold exceeded: ${reason}`, 'autostop');
        } else if (w.rps > 0 && (!bestHealthy || w.rps > bestHealthy.rps)) {
          bestHealthy = { ...w, t };
        }
      }
    }

    if (tick % 2 === 0) {
      const steps = agg.stepsSnapshot([...remoteSteps.values()]);
      publish(run.id, 'steps', steps);
      redis.set(keys.steps(run.id), JSON.stringify(steps), 'EX', 3600).catch(() => {});
    }
    if (tick % 5 === 0 && pending.size) void save();
    if (shared && tick % 5 === 0) void checkOthers();
  }

  if (local) {
    await local.exited;
    timeline.finish(0);
  }
  // Workers of this server stop at the same time as the lead; they get a moment to send their last data. Test servers
  // have as long as their connection may be gone.
  const ended = Date.now();
  const waiting = () => {
    const missing = (i: number) => !results.has(i) && !lost.has(i);
    const now = Date.now();
    if (goAt === null || killedAt) return now - Math.max(ended, killedAt ?? 0) < 15_000 && [...helpers.keys(), ...lastSeen.keys()].some(missing);
    return (now - ended < 60_000 && [...helpers.keys()].some(missing)) || (now - startedAt < hardLimitMs + LOST_SEC * 1000 && [...servers.keys()].some(missing));
  };
  while (shared && waiting()) {
    await drain();
    await sleep(250);
  }
  over = true;
  clearInterval(timer);
  await unsubscribe();
  await drain();
  await probe?.finish();
  timeline.flush(true);
  await save();

  const warnings: string[] = [];
  const all: ShardResult[] = local ? [await local.result(workerId, { stopped: !!stopMode })] : [];
  for (let i = local ? 1 : 0; i < n; i++) {
    const result = results.get(i);
    if (result) {
      all.push(result);
      continue;
    }
    if (!helpers.has(i) && !servers.has(i)) continue;
    // a run that never started has nothing to miss
    if (goAt === null) continue;
    const state = states.get(i);
    all.push({ ...EMPTY_RESULT, shard: i, workerId: servers.get(i)?.name ?? helpers.get(i)!, requests: state?.reqs ?? 0, failed: false, error: 'No final result', state });
    warnings.push(
      state
        ? `${who(i)} sent no final results; the summary has its share of the load only until its connection was lost`
        : `${who(i)} sent no results; its share of the load is missing from the summary`,
    );
  }

  // --- summary ---
  const ownConnect = round(agg.connect.quantile(0.5));
  for (const r of all) if (r.state) agg.mergeState(r.state);

  const durationSec = timeline.emitted.length || Math.round((Date.now() - startedAt) / 1000);
  const summary: any = agg.summary(durationSec, timeline.peak);

  // k6 evaluates thresholds per process; across workers a threshold passes only if it passed everywhere
  const thresholds = new Map<string, { metric: string; expr: string; ok: boolean }>();
  for (const r of all) {
    for (const th of r.thresholds) {
      const key = `${th.metric}\u001f${th.expr}`;
      const cur = thresholds.get(key);
      thresholds.set(key, { ...th, ok: (cur?.ok ?? true) && th.ok });
    }
  }
  summary.thresholds = [...thresholds.values()];
  const its = all.map((r) => r.iteration).filter((x): x is NonNullable<ShardResult['iteration']> => !!x);
  const itCount = its.reduce((a, x) => a + x.count, 0);
  if (its.length) {
    summary.iterationDuration = {
      avg: round(itCount ? its.reduce((a, x) => a + x.avg * x.count, 0) / itCount : its[0].avg),
      p95: round(Math.max(...its.map((x) => x.p95))),
    };
  }

  if (summary.droppedIterations > 0) {
    warnings.unshift(`${summary.droppedIterations} iterations could not start (dropped). The VU pool was too small for the target rate, or the system slowed down; increase maxVUs.`);
  }
  if (summary.blockedHosts.length) {
    const list = summary.blockedHosts.map((b: { key: string; count: number }) => `${b.key} (${b.count})`).join(', ');
    warnings.push(`Blocked requests to hosts outside the allowed list: ${list}. Add a host to the site's allowed hosts if it belongs to the test.`);
  }
  for (const r of all) for (const w of r.warnings) warnings.push(shared ? `${who(r.shard)}: ${w}` : w);
  if (probe) {
    summary.resources = { ...resourceStats(timeline.emitted), missed: probe.missed };
    if (probe.missed) warnings.push('Some resource samples are unavailable');
    const { cpuSamples, peakMemoryBytes, peakDiskBytes } = summary.resources;
    const absent = [!cpuSamples && 'CPU', peakMemoryBytes === null && 'memory', peakDiskBytes === null && 'disk'].filter(Boolean);
    if (absent.length) warnings.push(`The resource probe sent no values for: ${absent.join(', ')}`);
  }
  summary.warnings = warnings;
  const gens = all.map((r) => r.generator).filter((g): g is NonNullable<ShardResult['generator']> => !!g);
  summary.generator = gens.length
    ? {
        maxCpuPct: Math.max(...gens.map((g) => g.maxCpuPct ?? 0)),
        avgCpuPct: round(gens.reduce((a, g) => a + (g.avgCpuPct ?? 0), 0) / gens.length, 1),
        maxRssBytes: Math.max(...gens.map((g) => g.maxRssBytes)),
      }
    : null;
  if (shared) {
    summary.workers = all.map((r) => ({
      shard: r.shard + 1,
      workerId: r.workerId,
      testServerId: servers.get(r.shard)?.id ?? null,
      requests: r.requests,
      exitCode: r.exitCode,
      error: r.error,
      connectMs: r.state?.connect?.n ? round(Histo.from(r.state.connect).quantile(0.5)) : null,
      ...r.generator,
    }));
    // the lead's own numbers are not a separate state
    if (local && ownConnect !== null) summary.workers[0].connectMs = ownConnect;
  }
  summary.origin = [
    ...(own ? [{ kind: 'loadlab', id: null, name: 'LoadLab', location: '' }] : []),
    ...[...servers.values()].map(({ id, name, kind, location }) => ({ kind, id, name, location })),
  ];
  if (cfg.debug) summary.debug = debug;

  let capacity: any = null;
  if (as.enabled) {
    const bh = bestHealthy as (WindowStats & { t: number }) | null;
    const br = breach as (WindowStats & { t: number; reason: string }) | null;
    capacity = {
      limits: { p95Ms: as.p95Ms ?? null, errorRate: as.errorRate ?? null, windowSec: as.windowSec },
      breached: !!br,
      reason: br?.reason ?? null,
      maxHealthy: bh ? { t: bh.t, rps: round(bh.rps, 1), iterRate: round(bh.iterRate, 2), vus: bh.vus, p95: round(bh.p95), errRate: round(bh.errRate, 4) } : null,
      breachAt: br ? { t: br.t, rps: round(br.rps, 1), iterRate: round(br.iterRate, 2), vus: br.vus, p95: round(br.p95), errRate: round(br.errRate, 4) } : null,
    };
  }

  let status: 'completed' | 'stopped' | 'failed';
  let error: string | null = null;
  const mode = stopMode as StopMode | null;
  const incident = isolation ?? all.find((r) => r.isolation)?.isolation;
  if (incident) {
    status = 'failed';
    summary.isolation = incident;
    stopReason = 'Isolation check failed';
  } else if (mode === 'user' || mode === 'safety') status = 'stopped';
  else if (mode === 'failure') {
    status = 'failed';
    error = startError ?? stopReason;
  } else if (all.some((r) => r.failed)) {
    status = 'failed';
    error = all
      .filter((r) => r.failed)
      .map((r) => (shared ? `${who(r.shard)}: ${r.error}` : r.error))
      .join('\n');
  } else status = 'completed';
  const thresholdsPassed = incident ? false : summary.thresholds.length ? summary.thresholds.every((t: { ok: boolean }) => t.ok) : null;

  const allLogs = [notes.join('\n'), ...all.map((r) => (r.shard === 0 && local ? '' : `--- ${r.shard + 1}/${n}: ${r.workerId} ---\n`) + r.logs.join('\n'))].filter(Boolean).join('\n\n');

  await db
    .update(runs)
    .set({
      status,
      finishedAt: new Date(),
      summary,
      capacity,
      thresholdsPassed,
      // keep the existing value if there's no stop reason (undefined fields aren't updated)
      stopReason: stopReason ?? undefined,
      error,
      logs: allLogs,
    })
    .where(eq(runs.id, run.id));
  publish(run.id, 'status', { status, done: true });
  if (shared) {
    await Promise.all([...servers.values()].map((s) => releaseTestServer(s.id, run.id))).catch(() => {});
    await redis.del(keys.inbox(run.id), keys.go(run.id), ...Array.from({ length: n }, (_, i) => keys.shard(run.id, i))).catch(() => {});
  }
  if (local) active = null;
  remote.delete(activeRun);
  local?.cleanup();
  console.log(`[worker] ${run.id} finished: ${status} (requests=${summary.requests}${shared ? `, machines=${n}` : ''})`);
}
