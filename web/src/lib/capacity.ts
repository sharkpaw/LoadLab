export interface Measurement {
  cpuSecondsPerRequest: number | null;
  peakMemoryBytes: number | null;
  peakDiskBytes: number | null;
  cpuSamples: number;
}

export const assumptions = {
  cores: 4, ramGiB: 16, diskGiB: 256, reserve: 30,
  idleMilliCores: 1, idleMiB: 12, diskMiB: 128, activeMiB: 32,
  users: 2, rate: 0.5, concurrent: 5, daily: 25, weekly: 50, monthly: 80,
};

export function estimate(m: Measurement, a: typeof assumptions, healthyRps?: number) {
  if (!m.cpuSecondsPerRequest || m.cpuSamples < 2 || m.peakDiskBytes == null || m.peakMemoryBytes == null ||
      Object.values(a).some((v) => !Number.isFinite(v) || v < 0) || a.reserve >= 100 ||
      !a.cores || !a.ramGiB || !a.diskGiB || !a.rate || !a.users || !a.concurrent || !a.diskMiB ||
      a.concurrent > a.daily || a.daily > a.weekly || a.weekly > a.monthly || a.monthly > 100) return null;

  const usable = 1 - a.reserve / 100;
  const limits = {
    cpu: a.cores * usable,
    ram: a.ramGiB * 1024 * usable - m.peakMemoryBytes / 2 ** 20,
    disk: a.diskGiB * 1024 * usable - m.peakDiskBytes / 2 ** 20,
    throughput: healthyRps == null ? Infinity : healthyRps * usable,
  };
  const active = (n: number) => Math.ceil(n * a.concurrent / 100);
  const over = (n: number): keyof typeof limits | undefined => {
    const rps = active(n) * a.users * a.rate;
    if (n * a.idleMilliCores / 1000 + rps * m.cpuSecondsPerRequest! > limits.cpu) return 'cpu';
    if (n * a.idleMiB + active(n) * a.activeMiB > limits.ram) return 'ram';
    if (n * a.diskMiB > limits.disk) return 'disk';
    if (rps > limits.throughput) return 'throughput';
  };
  // Round concurrent tenants up during the search to budget for whole active tenants.
  let low = 0;
  let high = Math.max(1, Math.floor(limits.disk / a.diskMiB) + 1);
  if (!Number.isSafeInteger(high)) return null;
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (over(mid)) high = mid;
    else low = mid;
  }
  return {
    registered: low, concurrent: active(low), daily: Math.ceil(low * a.daily / 100),
    weekly: Math.ceil(low * a.weekly / 100), monthly: Math.ceil(low * a.monthly / 100),
    bottleneck: over(high)!, rps: active(low) * a.users * a.rate,
  };
}
