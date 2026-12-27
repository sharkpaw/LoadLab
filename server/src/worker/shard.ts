import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { RunnerConfig } from '../lib/compiler.js';
import { ProcSampler } from '../lib/proc.js';
import { Aggregator, round, type AggState, type Slice, type StepState } from './aggregator.js';

// One k6 process and what it measures. Used by the workers of this server and by test servers elsewhere, so nothing
// here may need the database, Redis or the server's settings.

export interface Isolation {
  target: string;
  foreign: string;
  flow: string;
  step: string;
  method: string;
  vu: number;
  iteration: number;
}

/** What one k6 process reports at the end. */
export interface ShardResult {
  isolation?: Isolation;
  shard: number;
  workerId: string;
  exitCode: number | null;
  failed: boolean;
  error: string | null;
  requests: number;
  thresholds: { metric: string; expr: string; ok: boolean }[];
  iteration: { avg: number; p95: number; count: number } | null;
  generator: { maxCpuPct: number | null; avgCpuPct: number | null; maxRssBytes: number; cores?: number; saturated?: boolean; machineCpuPct?: number | null } | null;
  warnings: string[];
  logs: string[];
  state?: AggState;
}

/** Messages to the lead worker: from helpers over a Redis list, from test servers through the gateway into the same list. */
export type ShardMsg =
  | { k: 'ready'; i: number; w: string }
  | { k: 'slices'; i: number; cpu: number | null; slices: Slice[] }
  | { k: 'steps'; i: number; steps: StepState[] }
  | { k: 'state'; i: number; state: AggState }
  | { k: 'log'; i: number; line: string }
  | { k: 'debug'; i: number; entry: Record<string, unknown> }
  | { k: 'isolation'; i: number; event: Isolation }
  | { k: 'final'; i: number; result: ShardResult };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** k6 execution segment boundary i/n, written the way k6 expects ("0", "1/3", "1"). */
const frac = (i: number, n: number) => (i === 0 ? '0' : i === n ? '1' : `${i}/${n}`);

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise((r) => srv.close(r));
  return port;
}

/** k6 status 4 = initialized and paused before the run */
const K6_PAUSED_BEFORE_RUN = 4;

export interface ShardOptions {
  config: RunnerConfig;
  shard: number;
  shards: number;
  /** Private directory of this process; it is emptied first and removed at the end */
  dir: string;
  k6Bin: string;
  runnerPath: string;
  env: NodeJS.ProcessEnv;
  /** CPU cores k6 may use, to tell when it is the limit */
  cores: number;
  /** Initialize and wait for resume() */
  paused: boolean;
  onSlice: (s: Slice) => void;
  /** Warnings and errors as they happen */
  onLog: (line: string) => void;
  onDebug: (entry: Record<string, unknown>) => void;
  onIsolation: (e: Isolation) => void;
}

export class K6Shard {
  readonly agg: Aggregator;
  readonly logs: string[] = [];
  readonly sampler: ProcSampler | null;
  /** Resolves when k6 has ended and everything it wrote was read */
  readonly exited: Promise<number | null>;
  ended = false;
  isolation?: Isolation;
  private readonly child: ChildProcess;
  private readonly summaryPath: string;
  private interrupted = false;
  private killTimer: NodeJS.Timeout | null = null;

  private constructor(
    private readonly o: ShardOptions,
    private readonly port: number,
  ) {
    this.agg = new Aggregator(o.onSlice);
    fs.rmSync(o.dir, { recursive: true, force: true });
    fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 });
    const configPath = path.join(o.dir, 'config.json');
    this.summaryPath = path.join(o.dir, 'summary.json');
    fs.writeFileSync(configPath, JSON.stringify(o.config), { mode: 0o600 });
    const n = o.shards;
    const args = [
      'run',
      '--quiet',
      '--no-color',
      '--log-format=json',
      o.paused ? `--address=127.0.0.1:${port}` : '--address=localhost:0',
      ...(o.paused ? ['--paused'] : []),
      ...(n > 1
        ? [`--execution-segment=${frac(o.shard, n)}:${frac(o.shard + 1, n)}`, `--execution-segment-sequence=${Array.from({ length: n + 1 }, (_, i) => frac(i, n)).join(',')}`]
        : []),
      '--system-tags=status,method,name,check,error_code,expected_response,scenario',
      '--out=json=-',
      '-e', `RUNNER_CONFIG=${configPath}`,
      '-e', `SUMMARY_PATH=${this.summaryPath}`,
      o.runnerPath,
    ];
    this.child = spawn(o.k6Bin, args, { cwd: o.dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...o.env, K6_NO_USAGE_REPORT: 'true' } });
    this.sampler = this.child.pid ? new ProcSampler(this.child.pid) : null;
    const read = Promise.all([this.readMetrics(), this.readLogs()]);
    // listen right away: k6 can exit while we are still waiting for the other workers
    this.exited = new Promise<number | null>((resolve) => {
      this.child.on('error', (err) => {
        this.log(`[spawn] ${err.message}`);
        resolve(-1);
      });
      this.child.on('exit', (code, signal) => {
        if (signal) this.log(`[k6] terminated by signal: ${signal}`);
        resolve(code);
      });
    }).then(async (code) => {
      this.ended = true;
      if (this.killTimer) clearTimeout(this.killTimer);
      await Promise.race([read, sleep(5000)]);
      this.agg.flush(true);
      return code;
    });
  }

  static async start(o: ShardOptions): Promise<K6Shard> {
    return new K6Shard(o, o.paused ? await freePort() : 0);
  }

  private log(line: string) {
    this.logs.push(line.length > 2000 ? line.slice(0, 2000) + '…' : line);
    if (this.logs.length > 300) this.logs.shift();
  }

  private readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): Promise<void> {
    stream.setEncoding('utf8');
    let carry = '';
    return new Promise((resolve) => {
      stream.on('data', (chunk: string) => {
        const text = carry + chunk;
        let start = 0;
        let nl: number;
        while ((nl = text.indexOf('\n', start)) !== -1) {
          onLine(text.slice(start, nl));
          start = nl + 1;
        }
        carry = text.slice(start);
      });
      stream.on('end', () => {
        if (carry) onLine(carry);
        resolve();
      });
      stream.on('error', (err: Error) => {
        this.log(`[metrics] ${err.message}`);
        resolve();
      });
    });
  }

  /** stdout: the metrics, one JSON object per line */
  private readMetrics() {
    return this.readLines(this.child.stdout!, (line) => {
      if (line.startsWith('{')) this.agg.line(line);
      else if (line.trim()) this.log(line);
    });
  }

  /** stderr: log lines in JSON; isolation alarms and debug traces are separated out */
  private readLogs() {
    let traces = 0;
    return this.readLines(this.child.stderr!, (line) => {
      if (!line.trim()) return;
      try {
        const j = JSON.parse(line);
        const msg = String(j.msg ?? '');
        if (msg.startsWith('__LLISOLATION__')) {
          if (this.isolation) return;
          this.isolation = JSON.parse(msg.slice('__LLISOLATION__'.length)) as Isolation;
          this.o.onIsolation(this.isolation);
          return;
        }
        if (msg.startsWith('__LLDBG__')) {
          if (traces++ < 500) this.o.onDebug(JSON.parse(msg.slice('__LLDBG__'.length)));
          return;
        }
        const text = `[${j.level ?? 'info'}] ${msg}${j.error ? ` — ${j.error}` : ''}`;
        this.log(text);
        if (j.level === 'error' || j.level === 'warning') this.o.onLog(text);
      } catch {
        this.log(line);
      }
    });
  }

  /** k6 REST API, for the paused start. */
  private async api(body?: unknown): Promise<any | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/v1/status`, {
        method: body ? 'PATCH' : 'GET',
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(2000),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  async isPaused(): Promise<boolean> {
    return (await this.api())?.data?.attributes?.status === K6_PAUSED_BEFORE_RUN;
  }

  /** Starts the paused test at the given moment, which becomes second 0. */
  async resume(at: number): Promise<boolean> {
    this.agg.startMs = at;
    await sleep(at - Date.now());
    return !!(await this.api({ data: { type: 'status', id: 'default', attributes: { paused: false } } }));
  }

  /**
   * k6 waits before every request to keep a site's rate limit. When the machine stalls, the waiting requests pile up and
   * leave at once. So before a limited test starts, k6 has to answer promptly for two seconds in a row.
   */
  async isCalm(timeoutMs = 20_000): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    let calm = 0;
    while (Date.now() < end && !this.ended) {
      const before = Date.now();
      await sleep(50);
      const late = Date.now() - before - 50;
      const asked = Date.now();
      const answered = await this.api();
      calm = answered && late < MAX_STALL_MS && Date.now() - asked < MAX_STALL_MS ? calm + 1 : 0;
      if (calm >= 20) return true;
      await sleep(50);
    }
    return false;
  }

  /** Requests in the worst second if they are far over this process's share of the site's rate limit, or null. */
  overRate(): number | null {
    const limit = this.o.config.options.rps as number | undefined;
    if (!limit) return null;
    const peak = this.agg.peakSent();
    return peak > 2 * limit + 1 ? peak : null;
  }

  /** Lets k6 end the test and write its summary; it is killed if that takes too long. */
  interrupt() {
    // a second SIGINT makes k6 abort without writing its summary
    if (this.interrupted || this.ended) return;
    this.interrupted = true;
    this.child.kill('SIGINT');
    this.killTimer = setTimeout(() => this.child.kill('SIGKILL'), 45_000);
  }

  kill() {
    if (!this.ended) this.child.kill('SIGKILL');
  }

  /** `stopped`: ending early was wanted. `failure`: why this process counts as failed although k6 may have ended well. */
  async result(workerId: string, { stopped, failure }: { stopped: boolean; failure?: string | null }): Promise<ShardResult> {
    const exitCode = await this.exited;
    const failed = !!failure || (!stopped && exitCode !== 0 && exitCode !== 99);
    const { cores } = this.o;
    const s = this.sampler;
    const saturated = !!s && s.maxCpu > 85 * cores;
    return {
      isolation: this.isolation,
      shard: this.o.shard,
      workerId,
      exitCode,
      failed,
      error: failed ? failure || this.logs.filter((l) => l.startsWith('[error]') || l.startsWith('[spawn]')).slice(-5).join('\n') || `k6 exit code: ${exitCode}` : null,
      requests: this.agg.totalReqs,
      ...this.readSummary(),
      generator: s ? { maxCpuPct: round(s.maxCpu, 1), avgCpuPct: round(s.samples ? s.sumCpu / s.samples : 0, 1), maxRssBytes: s.maxRss, cores, saturated } : null,
      warnings: saturated ? [`Load generator (k6) CPU reached ${Math.round(s.maxCpu)}% (${cores} cores). Results may be limited by the load generator; give the worker more CPU.`] : [],
      logs: this.logs,
    };
  }

  private readSummary(): Pick<ShardResult, 'thresholds' | 'iteration'> {
    let summary: any = null;
    try {
      summary = JSON.parse(fs.readFileSync(this.summaryPath, 'utf8'));
    } catch {
      /* missing if force-stopped */
    }
    const thresholds: ShardResult['thresholds'] = [];
    for (const [metric, m] of Object.entries<any>(summary?.metrics ?? {})) {
      for (const [expr, r] of Object.entries<any>(m.thresholds ?? {})) thresholds.push({ metric, expr, ok: !!r.ok });
    }
    const it = summary?.metrics?.iteration_duration?.values;
    return { thresholds, iteration: it ? { avg: it.avg, p95: it['p(95)'], count: summary.metrics.iterations?.values?.count ?? 0 } : null };
  }

  cleanup() {
    fs.rmSync(this.o.dir, { recursive: true, force: true });
  }
}

const MAX_STALL_MS = 250;
export const TOO_BUSY = "too busy to keep the site's request limit; close other programs or choose another test server";
