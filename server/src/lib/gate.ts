import { z } from 'zod';

const percent = z.number().min(0).max(10000);
export const GateSchema = z.strictObject({
  baselineId: z.uuid().optional(),
  p95Pct: percent.default(10),
  errorPoints: z.number().min(0).max(100).default(0.5),
  cpuPct: percent.default(15),
  memoryPct: percent.default(10),
});

interface Summary {
  latency?: { p95?: number };
  errorRate?: number;
  resources?: { cpuSecondsPerRequest?: number; peakMemoryBytes?: number };
}

export function evaluateGate(before: Summary, after: Summary, limits: z.infer<typeof GateSchema>) {
  const check = (key: string, reference: number | undefined, current: number | undefined, limit: number, points = false) => {
    if (reference == null || current == null || !Number.isFinite(reference) || !Number.isFinite(current)) {
      return { key, reference, current, limit, delta: null, missing: true, passed: false };
    }
    const difference = current - reference;
    const delta = points ? difference * 100 : reference ? difference / reference * 100 : current ? null : 0;
    const maximum = reference + (points ? 1 : reference) * limit / 100;
    return { key, reference, current, limit, delta, missing: false, passed: current <= maximum };
  };
  const checks = [
    check('p95', before.latency?.p95, after.latency?.p95, limits.p95Pct),
    check('errorRate', before.errorRate, after.errorRate, limits.errorPoints, true),
    check('cpuSecondsPerRequest', before.resources?.cpuSecondsPerRequest, after.resources?.cpuSecondsPerRequest, limits.cpuPct),
    check('peakMemoryBytes', before.resources?.peakMemoryBytes, after.resources?.peakMemoryBytes, limits.memoryPct),
  ];
  return { passed: checks.every((c) => c.passed), checks };
}
