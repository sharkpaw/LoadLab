import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

const CLK_TCK = 100;

function readFile(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return null;
  }
}

/** cgroup v2 (container) limits and usage; null if unavailable. */
export function cgroupInfo() {
  const memCur = readFile('/sys/fs/cgroup/memory.current');
  if (memCur === null) return null;
  const memMax = readFile('/sys/fs/cgroup/memory.max');
  const cpuMax = readFile('/sys/fs/cgroup/cpu.max');
  const cpuStat = readFile('/sys/fs/cgroup/cpu.stat');
  let cpuLimit: number | null = null;
  if (cpuMax) {
    const [q, p] = cpuMax.split(' ');
    if (q !== 'max') cpuLimit = Number(q) / Number(p);
  }
  const usageUsec = cpuStat ? Number(/usage_usec (\d+)/.exec(cpuStat)?.[1] ?? 0) : 0;
  return {
    memoryBytes: Number(memCur),
    memoryLimitBytes: memMax && memMax !== 'max' ? Number(memMax) : null,
    cpuLimitCores: cpuLimit,
    cpuUsageUsec: usageUsec,
  };
}

/** Reads a process's CPU ticks and RSS on Linux. */
export function procStat(pid: number): { cpuTicks: number; rssBytes: number } | null {
  const stat = readFile(`/proc/${pid}/stat`);
  if (!stat) return null;
  const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // after[0]=state (field 3) → utime=field 14 => index 11, stime => 12, rss => 21
  const utime = Number(after[11]);
  const stime = Number(after[12]);
  const rssPages = Number(after[21]);
  return { cpuTicks: utime + stime, rssBytes: rssPages * 4096 };
}

/** The same on macOS, which has no /proc. `time` is minutes:seconds, with hours or days in front after a while. */
function psStat(pid: number): { cpuTicks: number; rssBytes: number } | null {
  try {
    const [time, rss] = execFileSync('/bin/ps', ['-o', 'time=,rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim().split(/\s+/);
    const seconds = time.split(/[:-]/).reduce((sum, part) => sum * 60 + Number(part), 0);
    return { cpuTicks: seconds * CLK_TCK, rssBytes: Number(rss) * 1024 };
  } catch {
    return null;
  }
}

/**
 * CPU ticks and RSS of a process and all its descendants (k6 browser runs spawn Chromium processes).
 * Children's ticks include reaped children (cutime/cstime), so the total doesn't drop when a page closes.
 */
export function treeStat(pid: number): { cpuTicks: number; rssBytes: number } | null {
  if (process.platform === 'darwin') return psStat(pid);
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc').filter((e) => /^\d+$/.test(e));
  } catch {
    return procStat(pid);
  }
  const procs = new Map<number, { ppid: number; ticks: number; rss: number }>();
  for (const e of entries) {
    const stat = readFile(`/proc/${e}/stat`);
    if (!stat) continue;
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    procs.set(Number(e), { ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]), rss: Number(f[21]) * 4096 });
  }
  const root = procs.get(pid);
  if (!root) return null;
  const children = new Map<number, number[]>();
  for (const [id, p] of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), id]);
  let cpuTicks = 0;
  let rssBytes = 0;
  const todo = [pid];
  while (todo.length) {
    const id = todo.pop()!;
    const p = procs.get(id);
    if (!p) continue;
    cpuTicks += p.ticks;
    rssBytes += p.rss;
    todo.push(...(children.get(id) ?? []));
  }
  return { cpuTicks, rssBytes };
}

/** Periodic CPU% sampler for a PID and its child processes. */
export class ProcSampler {
  private last: { ticks: number; at: number } | null = null;
  maxCpu = 0;
  maxRss = 0;
  samples = 0;
  sumCpu = 0;

  constructor(private pid: number) {}

  sample(): { cpu: number; rss: number } | null {
    const s = treeStat(this.pid);
    if (!s) return null;
    const now = Date.now();
    let cpu = 0;
    if (this.last) {
      const dt = (now - this.last.at) / 1000;
      // a child that exits before its parent reaps it takes its ticks along; never report negative CPU
      if (dt > 0) cpu = Math.max(0, ((s.cpuTicks - this.last.ticks) / CLK_TCK / dt) * 100);
    }
    this.last = { ticks: s.cpuTicks, at: now };
    if (cpu > this.maxCpu) this.maxCpu = cpu;
    if (s.rssBytes > this.maxRss) this.maxRss = s.rssBytes;
    this.samples++;
    this.sumCpu += cpu;
    return { cpu, rss: s.rssBytes };
  }
}

/** CPU cores this process may use. */
export const availableCores = () => cgroupInfo()?.cpuLimitCores ?? os.cpus().length;

function memoryUse(): { total: number; used: number } {
  const cg = cgroupInfo();
  if (cg?.memoryLimitBytes) return { total: cg.memoryLimitBytes, used: cg.memoryBytes };
  const total = os.totalmem();
  if (process.platform === 'darwin') {
    // os.freemem() leaves out memory that macOS gives back on demand
    try {
      const text = execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 2000 });
      const size = Number(/page size of (\d+)/.exec(text)?.[1]);
      const pages = ['free', 'inactive', 'speculative', 'purgeable'].reduce((sum, name) => sum + Number(new RegExp(`Pages ${name}:\\s+(\\d+)`).exec(text)?.[1] ?? 0), 0);
      return { total, used: Math.max(0, total - pages * size) };
    } catch {
      /* fall through */
    }
  }
  return { total, used: total - os.freemem() };
}

/** How busy the whole machine is, other programs included. Container limits count where there are any. */
export class MachineMeter {
  private last: { idle: number; total: number; cgroupUsec: number; at: number } | null = null;

  sample(): { cpuPct: number | null; memTotal: number; memUsed: number } {
    let idle = 0;
    let total = 0;
    for (const { times } of os.cpus()) {
      idle += times.idle;
      total += times.user + times.nice + times.sys + times.irq + times.idle;
    }
    const cg = cgroupInfo();
    const now = { idle, total, cgroupUsec: cg?.cpuUsageUsec ?? 0, at: Date.now() };
    const last = this.last;
    this.last = now;
    const memory = memoryUse();
    let cpuPct: number | null = null;
    if (last && now.total > last.total) {
      cpuPct = 100 * (1 - (now.idle - last.idle) / (now.total - last.total));
      if (cg?.cpuLimitCores && now.at > last.at) cpuPct = Math.max(cpuPct, (now.cgroupUsec - last.cgroupUsec) / 10 / (now.at - last.at) / cg.cpuLimitCores);
      cpuPct = Math.round(Math.min(100, Math.max(0, cpuPct)));
    }
    return { cpuPct, memTotal: memory.total, memUsed: memory.used };
  }
}
