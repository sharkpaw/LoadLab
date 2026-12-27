import { spawn } from 'node:child_process';
import path from 'node:path';
import { effectiveSafety, errorStop, minutesOpen } from '../lib/safety.js';
import { MachineMeter } from '../lib/proc.js';
import { type AggState, round, sliceToWire, Timeline, type Slice } from '../worker/aggregator.js';
import { K6Shard, sleep, TOO_BUSY } from '../worker/shard.js';
import { guardHosts, Refused } from './guard.js';
import { GatewayError, type Link } from './link.js';
import { type AgentMsg, type ApprovedHost, type Job, OFFLINE_SEC } from './protocol.js';
import { writeScripts } from './scripts.js';

/** What the owner of the machine sees of the running test. */
export interface JobStatus {
  runId: string;
  name: string;
  site: string;
  host: string;
  state: 'preparing' | 'running' | 'stopping' | 'sending';
  startedAt: number | null;
  durationSec: number;
  vus: number;
  rps: number;
  p95: number | null;
  errorRate: number;
  requests: number;
  cpuPct: number | null;
  /** Set while LoadLab cannot be reached */
  offlineSec: number;
}

export interface JobLimits {
  hosts: ApprovedHost[];
  cores: number;
  maxVus: number;
  k6Bin: string;
  workDir: string;
  instance: string;
}

/** Tells LoadLab why this machine does not run a test. */
export async function refuse(link: Pick<Link, 'events'>, runId: string, instance: string, message: string) {
  await link.events(runId, { instance, seq: 1, messages: [{ k: 'final', result: failedResult(message) }] });
}

function failedResult(message: string, state?: AggState): Extract<AgentMsg, { k: 'final' }>['result'] {
  const none = { b: [], n: 0, sum: 0, min: 0, max: 0 };
  return {
    exitCode: null, failed: true, error: message, requests: state?.reqs ?? 0, thresholds: [], iteration: null, generator: null, warnings: [], logs: [`[error] ${message}`],
    state: state ?? { total: none, reqs: 0, fails: 0, iters: 0, dropped: 0, bytesIn: 0, bytesOut: 0, maxVus: 0, steps: [], flows: [], statuses: [], errorCodes: [], checks: [], abortSteps: [], blocked: [] },
  };
}

/** Runs one share of a test on this machine and reports it. Ends early when LoadLab, the owner or a limit says so. */
export class RunningJob {
  private queue: AgentMsg[] = [];
  private seq = 0;
  private k6: K6Shard | null = null;
  private lastContact = Date.now();
  private goAt: number | null = null;
  private stopReason: string | null = null;
  private stopped = false;
  /** LoadLab no longer wants to hear about this run */
  private dropped = false;
  private finalQueued = false;
  private timeline = new Timeline(1, () => {});
  private readonly meter = new MachineMeter();
  private machineCpu = { sum: 0, samples: 0 };
  private state: JobStatus['state'] = 'preparing';
  readonly done: Promise<void>;

  constructor(
    private readonly job: Job,
    private readonly link: Pick<Link, 'events'>,
    private readonly limits: JobLimits,
    private readonly onRefused: (hosts: ApprovedHost[]) => void,
  ) {
    this.done = Promise.all([this.run(), this.deliver()]).then(() => {});
  }

  status(): JobStatus {
    const last = this.timeline.emitted.at(-1);
    const { meta } = this.job.config;
    const offline = Math.round((Date.now() - this.lastContact) / 1000);
    return {
      runId: this.job.runId,
      name: this.job.name,
      site: this.job.siteName,
      host: new URL(this.job.config.baseUrl).host,
      state: this.state,
      startedAt: this.goAt && this.goAt <= Date.now() ? this.goAt : null,
      durationSec: meta.estDurationSec,
      vus: last?.vus ?? 0,
      rps: last?.rps ?? 0,
      p95: last?.p95 ?? null,
      errorRate: last?.err_rate ?? 0,
      requests: this.k6?.agg.totalReqs ?? 0,
      cpuPct: this.timeline.cpu[0],
      offlineSec: offline > 5 ? offline : 0,
    };
  }

  /** `reason`: the test counts as failed because of it; without one, ending early was wanted. */
  stop(mode: 'stop' | 'kill', reason?: string) {
    if (!this.stopped) {
      this.stopped = true;
      this.stopReason = reason ?? null;
      this.state = 'stopping';
    }
    if (mode === 'kill') this.k6?.kill();
    else this.k6?.interrupt();
  }

  /** The key was revoked or the run is gone: nobody is there to report to. */
  drop() {
    this.dropped = true;
    this.stop('kill');
  }

  private async run() {
    const { job, limits } = this;
    const cfg = job.config;
    const slices: Slice[] = [];
    const awake = this.keepAwake();
    let timer: NodeJS.Timeout | undefined;
    try {
      const share = Math.ceil(cfg.meta.peakVus / job.shards);
      if (share > limits.maxVus) throw new Refused(`This machine may generate at most ${limits.maxVus} users; its share is ${share}`);
      const { blacklistIPs } = await guardHosts(cfg, limits.hosts);
      const dir = path.join(limits.workDir, `run-${job.runId}`);
      const k6 = await K6Shard.start({
        config: { ...cfg, options: { ...cfg.options, blacklistIPs } },
        shard: job.shard,
        shards: job.shards,
        dir,
        k6Bin: limits.k6Bin,
        runnerPath: writeScripts(path.join(limits.workDir, 'scripts')),
        // nothing of this machine's environment: k6 would read proxies and its own settings from there
        env: { HOME: dir, TMPDIR: dir, GOMAXPROCS: String(Math.max(1, Math.ceil(limits.cores))), K6_AUTO_EXTENSION_RESOLUTION: 'false', ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: dir, TEMP: dir } : {}) },
        cores: limits.cores,
        paused: true,
        onSlice: (s) => {
          slices.push(s);
          this.timeline.add(0, s);
        },
        onLog: (line) => this.send({ k: 'log', line }),
        onDebug: (entry) => this.send({ k: 'debug', entry }),
        onIsolation: (event) => this.send({ k: 'isolation', event }),
      });
      this.k6 = k6;
      if (this.stopped) k6.kill();

      while (!k6.ended && !(await k6.isPaused())) await sleep(200);
      if (cfg.options.rps && !k6.ended && !(await k6.isCalm())) throw new Refused(`It is ${TOO_BUSY}`);
      if (!k6.ended) this.send({ k: 'ready' });
      while (!k6.ended && this.goAt === null) {
        await sleep(100);
        this.checkConnection();
      }
      if (this.goAt !== null && !(await k6.resume(this.goAt))) this.stop('kill', 'Could not resume the paused k6 process');
      if (!this.stopped) this.state = 'running';

      let tick = 0;
      let lastTick = Date.now();
      this.meter.sample();
      timer = setInterval(() => {
        tick++;
        const now = Date.now();
        if (now - lastTick > 20_000) this.stop('stop', 'The computer was asleep during the test');
        lastTick = now;
        const cpu = k6.sampler?.sample();
        this.timeline.cpu[0] = cpu ? round(cpu.cpu, 1) : null;
        this.machineCpu.sum += this.meter.sample().cpuPct ?? 0;
        this.machineCpu.samples++;
        k6.agg.flush();
        this.timeline.flush();
        if (slices.length) this.send({ k: 'slices', cpu: this.timeline.cpu[0], slices: slices.splice(0).map(sliceToWire) as never });
        if (tick % 5 === 0) this.send({ k: 'state', state: k6.agg.exportState() });
        this.checkLimits();
        this.checkConnection();
      }, 1000);
      await k6.exited;
      clearInterval(timer);
      if (slices.length) this.send({ k: 'slices', cpu: null, slices: slices.splice(0).map(sliceToWire) as never });
      const { shard: _shard, workerId: _worker, ...result } = await k6.result('', { stopped: this.stopped, failure: this.stopReason });
      const machineCpuPct = Math.round(this.machineCpu.sum / Math.max(1, this.machineCpu.samples));
      const generator = result.generator && { ...result.generator, cores: result.generator.cores!, saturated: !!result.generator.saturated || machineCpuPct > 90, machineCpuPct };
      const warnings = [...result.warnings];
      if (generator?.saturated && !result.warnings.length) warnings.push(`The whole computer was busy (CPU ${machineCpuPct}%). Results may be limited by the load generator; close other programs or choose another test server.`);
      this.final({ ...result, warnings, generator, logs: result.logs.slice(-100), state: k6.agg.exportState() });
    } catch (err) {
      if (err instanceof Refused && err.hosts.length) this.onRefused(err.hosts);
      this.k6?.kill();
      await this.k6?.exited;
      this.final(failedResult((err as Error).message, this.k6?.agg.exportState()));
    } finally {
      clearInterval(timer);
      awake();
      this.k6?.cleanup();
    }
  }

  private final(result: Extract<AgentMsg, { k: 'final' }>['result']) {
    this.state = 'sending';
    this.finalQueued = true;
    this.queue.push({ k: 'final', result });
  }

  /** The site's safety limits, watched here as well: LoadLab may be out of reach when one is broken. */
  private checkLimits() {
    if (this.stopped || !this.goAt) return;
    const { meta, options } = this.job.config;
    const safety = meta.safety ?? effectiveSafety({});
    const peak = this.k6!.overRate();
    const reason =
      (safety.hours && !minutesOpen(safety.hours) && 'Safety limit: the allowed hours ended') ||
      errorStop(safety, (s) => this.timeline.window(s)) ||
      (peak && `Safety limit: the load generator sent ${peak} requests within one second (its limit is ${options.rps})`) ||
      (Date.now() - this.goAt > (meta.estDurationSec + 360) * 1000 && 'Maximum duration exceeded');
    if (reason) this.stop('stop', reason);
  }

  private checkConnection() {
    if (Date.now() - this.lastContact > OFFLINE_SEC * 1000) this.stop('stop', `LoadLab could not be reached for ${OFFLINE_SEC} s`);
  }

  private send(m: AgentMsg) {
    // logs of a noisy test must not push out measurements while the connection is gone
    if ((m.k === 'log' || m.k === 'debug') && this.queue.length > 500) return;
    // only the latest totals are of interest
    if (m.k === 'state') this.queue = this.queue.filter((q) => q.k !== 'state');
    this.queue.push(m);
  }

  /** Sends what has piled up, in order. An unanswered request is repeated as it was, so nothing is counted twice. */
  private async deliver() {
    const giveUpAfter = (OFFLINE_SEC + 60) * 1000;
    while (!this.dropped) {
      const finished = this.finalQueued && this.queue.length <= 100;
      const messages = this.queue.splice(0, 100);
      const seq = ++this.seq;
      for (let wait = 500; ; wait = Math.min(wait * 2, 4000)) {
        const asked = Date.now();
        try {
          const reply = await this.link.events(this.job.runId, { instance: this.limits.instance, seq, messages });
          const now = Date.now();
          this.lastContact = now;
          if (reply.stop) this.stop(reply.stop);
          // the answer took about half the round trip to get here
          if (reply.goIn !== null) this.goAt ??= now + reply.goIn - (now - asked) / 2;
          break;
        } catch (err) {
          if (err instanceof GatewayError && [401, 403, 410].includes(err.status)) return this.drop();
          // a request that LoadLab does not accept would not get better by repeating it
          if (err instanceof GatewayError && [400, 413].includes(err.status)) {
            this.stop('stop', `LoadLab did not accept the results: ${err.message}`);
            break;
          }
          if (this.finalQueued && Date.now() - this.lastContact > giveUpAfter) return;
          await sleep(wait);
        }
      }
      if (finished) return;
      // before the start the answer says when it starts, so ask more often
      if (!this.finalQueued) await sleep(this.goAt === null ? 500 : 1000);
    }
  }

  /** Keeps a Mac from falling asleep while the test runs. */
  private keepAwake(): () => void {
    if (process.platform !== 'darwin') return () => {};
    const child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    child.on('error', () => {});
    return () => void child.kill();
  }
}
