import os from 'node:os';
import { redis, keys } from './redis.js';
import type { Role } from './config.js';
import { cgroupInfo } from './proc.js';

let lastCg: { usec: number; at: number } | null = null;
let lastProc: { usage: NodeJS.CpuUsage; at: number } | null = null;

export function nodeStats(role: Role, id: string, extra: Record<string, unknown> = {}) {
  const now = Date.now();
  const cg = cgroupInfo();
  let containerCpuPct: number | null = null;
  if (cg) {
    if (lastCg) containerCpuPct = ((cg.cpuUsageUsec - lastCg.usec) / 1000 / (now - lastCg.at)) * 100;
    lastCg = { usec: cg.cpuUsageUsec, at: now };
  }
  const usage = process.cpuUsage();
  let processCpuPct: number | null = null;
  if (lastProc) {
    const d = (usage.user - lastProc.usage.user + usage.system - lastProc.usage.system) / 1000;
    processCpuPct = (d / (now - lastProc.at)) * 100;
  }
  lastProc = { usage, at: now };
  const mem = process.memoryUsage();
  return {
    id,
    role,
    hostname: os.hostname(),
    at: new Date(now).toISOString(),
    uptimeSec: Math.round(process.uptime()),
    cpus: os.cpus().length,
    loadavg: os.loadavg(),
    hostMemTotal: os.totalmem(),
    hostMemFree: os.freemem(),
    processCpuPct,
    processRss: mem.rss,
    heapUsed: mem.heapUsed,
    container: cg ? { cpuPct: containerCpuPct, cpuLimitCores: cg.cpuLimitCores, memoryBytes: cg.memoryBytes, memoryLimitBytes: cg.memoryLimitBytes } : null,
    ...extra,
  };
}

/** Writes node stats to Redis every 5s (for the system page). */
export function startReporter(role: Role, id: string, extra: () => Record<string, unknown> = () => ({})) {
  const tick = async () => {
    try {
      const s = nodeStats(role, id, extra());
      await redis.hset(keys.nodes, id, JSON.stringify(s));
    } catch (err) {
      console.error('[reporter]', (err as Error).message);
    }
  };
  nodeStats(role, id); // initialize the CPU baseline
  const h = setInterval(tick, 5000);
  h.unref();
  setTimeout(tick, 1000).unref();
  return () => {
    clearInterval(h);
    redis.hdel(keys.nodes, id).catch(() => {});
  };
}
