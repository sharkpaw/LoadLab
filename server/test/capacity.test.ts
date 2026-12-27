import { expect, test } from 'bun:test';
import { assumptions, estimate } from '../../web/src/lib/capacity';

const m = { cpuSamples: 5, cpuSecondsPerRequest: 0.01, peakMemoryBytes: 2 ** 30, peakDiskBytes: 2 ** 30 };

test('capacity reserves measured overhead, accounts for peak users and names the limiting resource', () => {
  expect(estimate(m, { ...assumptions, reserve: 0, diskGiB: 2 })).toMatchObject({ registered: 8, concurrent: 1, bottleneck: 'disk' });
  expect(estimate(m, { ...assumptions, cores: 0.1 })?.bottleneck).toBe('cpu');
  expect(estimate(m, { ...assumptions, ramGiB: 1 })).toMatchObject({ registered: 0, bottleneck: 'ram' });
  expect(estimate(m, assumptions, 10)).toMatchObject({ registered: 140, concurrent: 7, daily: 35, weekly: 70, monthly: 112, bottleneck: 'throughput' });
});

test('capacity rejects missing data and contradictory activity assumptions', () => {
  expect(estimate({ ...m, cpuSecondsPerRequest: null }, assumptions)).toBeNull();
  expect(estimate(m, { ...assumptions, weekly: 5 })).toBeNull();
  expect(estimate(m, { ...assumptions, reserve: 100 })).toBeNull();
});
