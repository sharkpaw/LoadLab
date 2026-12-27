import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import pkg from '../../package.json' with { type: 'json' };
import { availableCores, MachineMeter } from '../lib/proc.js';
import { isPrivateHost, openJob, Refused } from './guard.js';
import { type JobStatus, refuse, RunningJob } from './job.js';
import { GatewayError, Link } from './link.js';
import { type ApprovedHost, type PollReplySchema, POLL_SEC, PROTOCOL, type Report } from './protocol.js';
import { ownScriptsHash } from './scripts.js';

export interface AgentSettings {
  paused: boolean;
  /** Cores that tests may use */
  cores: number;
  /** null: estimated from cores and memory */
  maxVus: number | null;
  hosts: ApprovedHost[];
}

export interface AgentStatus {
  connection: 'unpaired' | 'connecting' | 'online' | 'offline' | 'revoked';
  error: string | null;
  server: string | null;
  name: string | null;
  version: string;
  cores: number;
  totalCores: number;
  cpuPct: number | null;
  memTotal: number;
  memUsed: number;
  maxVus: number;
  paused: boolean;
  job: JobStatus | null;
  /** The last test and how it ended here */
  last: { name: string; site: string; requests: number; endedAt: number } | null;
  /** Hosts a test wanted to reach; the owner may approve them */
  wanted: { host: string; site: string; private: boolean }[];
}

const totalCores = os.cpus().length;

/** Rough, on the careful side: a user takes a few MB, and one core serves about a thousand users that pause between clicks. */
export const estimateVus = (cores: number, memTotal: number) => Math.max(10, Math.floor(Math.min(cores * 1000, (memTotal * 0.5) / (4 * 1024 * 1024)) / 10) * 10);

const platform = `${{ darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform as string] ?? process.platform} ${process.arch}`;

/** Keeps in touch with one LoadLab and runs the tests it sends, one at a time. */
export class Agent {
  private link: Link | null = null;
  private job: RunningJob | null = null;
  private last: AgentStatus['last'] = null;
  private connection: AgentStatus['connection'] = 'unpaired';
  private error: string | null = null;
  private name: string | null = null;
  private wanted: AgentStatus['wanted'] = [];
  private machine: ReturnType<MachineMeter['sample']>;
  private readonly meter = new MachineMeter();
  private readonly instance = crypto.randomUUID();
  private readonly finished = new Set<string>();
  private latencyMs: number | null = null;
  private latencyAt = 0;
  private interrupt = new AbortController();
  private readonly k6Version: string;

  constructor(
    private settings: AgentSettings,
    private readonly o: { k6Bin: string; workDir: string; log: (line: string) => void; onContact?: () => void },
  ) {
    this.machine = this.meter.sample();
    this.k6Version = execFileSync(o.k6Bin, ['version'], { encoding: 'utf8' }).trim().split('\n')[0];
    setInterval(() => (this.machine = this.meter.sample()), 3000).unref();
  }

  get cores() {
    return Math.min(this.settings.cores, availableCores());
  }

  get maxVus() {
    return this.settings.maxVus ?? estimateVus(this.cores, this.machine.memTotal);
  }

  report(): Report {
    const { cpuPct, memTotal, memUsed } = this.machine;
    return {
      protocol: PROTOCOL,
      version: pkg.version,
      scripts: ownScriptsHash,
      k6Version: this.k6Version,
      platform,
      cores: this.cores,
      totalCores,
      cpuPct,
      memTotal,
      memUsed,
      maxVus: this.maxVus,
      paused: this.settings.paused,
      hosts: this.settings.hosts,
      latencyMs: this.latencyMs,
    };
  }

  status(): AgentStatus {
    const { cpuPct, memTotal, memUsed } = this.machine;
    return {
      connection: this.connection,
      error: this.error,
      server: this.link?.server ?? null,
      name: this.name,
      version: pkg.version,
      cores: this.cores,
      totalCores,
      cpuPct,
      memTotal,
      memUsed,
      maxVus: this.maxVus,
      paused: this.settings.paused,
      job: this.job?.status() ?? null,
      last: this.last,
      wanted: this.wanted.filter((w) => !this.settings.hosts.some((h) => h.host === w.host && (h.private || !w.private))),
    };
  }

  /** Applies at once; a running test keeps the limits it was started with. */
  update(settings: Partial<AgentSettings>) {
    this.settings = { ...this.settings, ...settings };
    this.interrupt.abort();
  }

  connect(server: string, key: string) {
    this.disconnect();
    const link = (this.link = new Link(server, key));
    this.connection = 'connecting';
    this.error = null;
    void this.loop(link);
  }

  disconnect() {
    this.job?.drop();
    this.link = null;
    this.name = null;
    this.wanted = [];
    this.connection = 'unpaired';
    this.interrupt.abort();
  }

  /** Ends the running test; LoadLab hears why. */
  async stopJob(reason: string) {
    this.job?.stop('stop', reason);
    await this.job?.done;
  }

  private async loop(link: Link) {
    let failures = 0;
    while (this.link === link) {
      this.interrupt = new AbortController();
      const { signal } = this.interrupt;
      const nonce = crypto.randomBytes(24).toString('base64url');
      const busy = this.job?.status().runId ?? null;
      let pause = busy || this.settings.paused ? 10_000 : 0;
      try {
        await this.measureLatency(link);
        const reply = await link.poll({ instance: this.instance, report: this.report(), busy, wait: this.connection === 'online', nonce }, AbortSignal.any([signal, AbortSignal.timeout((POLL_SEC + 15) * 1000)]));
        if (this.link !== link) return;
        failures = 0;
        this.connection = 'online';
        this.error = null;
        this.name = reply.name;
        this.o.onContact?.();
        for (const w of reply.wanted) if (!this.wanted.some((x) => x.host === w.host)) this.wanted.push({ ...w, private: await isPrivateHost(w.host) });
        if (reply.job && !this.job) await this.accept(link, reply.job, nonce);
      } catch (err) {
        if (this.link !== link) return;
        if (signal.aborted) continue;
        if (err instanceof GatewayError && err.status === 401) {
          this.job?.drop();
          this.connection = 'revoked';
          this.error = 'LoadLab no longer accepts this machine. Connect it again with a new pairing code.';
          this.o.log(this.error);
          return;
        }
        failures++;
        this.connection = 'offline';
        this.error = (err as Error).message;
        if (failures === 1 || failures % 20 === 0) this.o.log(`LoadLab cannot be reached: ${this.error}`);
        pause = Math.min(30_000, 1000 * 2 ** Math.min(failures, 5));
      }
      if (pause) await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pause);
        signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }

  private async accept(link: Link, sent: NonNullable<ReturnType<typeof PollReplySchema.parse>['job']>, nonce: string) {
    let job;
    try {
      job = openJob(sent, { publicKey: link.publicKey, testServerId: link.id, nonce, scripts: ownScriptsHash });
    } catch (err) {
      this.error = (err as Error).message;
      this.o.log(`Refused a test: ${this.error}`);
      if (err instanceof Refused && err.runId) await refuse(link, err.runId, this.instance, err.message).catch(() => {});
      // do not ask for the same test again right away
      await new Promise((r) => setTimeout(r, 5000));
      return;
    }
    if (this.settings.paused) return void (await refuse(link, job.runId, this.instance, 'Paused by its owner').catch(() => {}));
    // LoadLab has not noticed yet that this one is over
    if (this.finished.has(job.runId)) return void (await new Promise((r) => setTimeout(r, 1000)));
    this.o.log(`Test "${job.name}" (${job.siteName}), share ${job.shard + 1}/${job.shards}`);
    const running = new RunningJob(job, link, { hosts: this.settings.hosts, cores: this.cores, maxVus: this.maxVus, k6Bin: this.o.k6Bin, workDir: this.o.workDir, instance: this.instance }, (hosts) => {
      this.wanted = [...this.wanted.filter((w) => !hosts.some((h) => h.host === w.host)), ...hosts.map((h) => ({ ...h, site: job.siteName }))];
    });
    this.job = running;
    void running.done.then(() => {
      const { requests, name, site } = running.status();
      this.finished.add(job.runId);
      this.last = { name, site, requests, endedAt: Date.now() };
      this.job = null;
      this.o.log(`Test "${name}" ended here: ${requests} requests`);
      // report "free" at once
      this.interrupt.abort();
    });
  }

  private async measureLatency(link: Link) {
    if (Date.now() - this.latencyAt < 60_000) return;
    this.latencyAt = Date.now();
    const ping = async () => {
      const t = performance.now();
      await (await fetch(`${link.server}/api/health`, { signal: AbortSignal.timeout(5000), redirect: 'error' })).arrayBuffer();
      return performance.now() - t;
    };
    // the first one also opens the connection
    this.latencyMs = await ping().then(ping).then((ms) => Math.round(ms * 10) / 10, () => null);
  }
}
