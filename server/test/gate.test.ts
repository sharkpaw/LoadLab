import { expect, test } from 'bun:test';
import { evaluateGate, GateSchema } from '../src/lib/gate';

const baseline = { latency: { p95: 100 }, errorRate: 0, resources: { cpuSecondsPerRequest: 0.01, peakMemoryBytes: 100 } };
const limits = GateSchema.parse({});

test('gate uses inclusive percent limits and absolute error percentage points', () => {
  const current = { latency: { p95: 110 }, errorRate: 0.005, resources: { cpuSecondsPerRequest: 0.0115, peakMemoryBytes: 110 } };
  expect(evaluateGate(baseline, current, limits).passed).toBe(true);
  expect(evaluateGate(baseline, { ...current, errorRate: 0.006 }, limits).passed).toBe(false);
  expect(evaluateGate(baseline, { ...current, resources: { ...current.resources, peakMemoryBytes: 111 } }, limits).passed).toBe(false);
});

test('missing metrics, growth from zero and misspelled limits do not pass', () => {
  expect(evaluateGate(baseline, {}, limits).passed).toBe(false);
  expect(evaluateGate({ ...baseline, latency: { p95: 0 } }, baseline, limits).passed).toBe(false);
  expect(GateSchema.safeParse({ p95: 3 }).success).toBe(false);
});
