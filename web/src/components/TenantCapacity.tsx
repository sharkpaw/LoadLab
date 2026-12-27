import { useState } from 'react';
import { assumptions, estimate, type Measurement } from '../lib/capacity';
import { fmtBytes, fmtNum } from '../lib/format';
import { t } from '../lib/i18n';
import { Alert, Card, Field, NumberInput, Stat } from './ui';

export function TenantCapacity({ measured, rps, breakpoint }: { measured: Measurement; rps?: number; breakpoint: boolean }) {
  const [a, set] = useState(assumptions);
  const result = estimate(measured, a, breakpoint ? rps : undefined);
  const resources = { cpu: t('CPU'), ram: t('Memory'), disk: t('Disk'), throughput: t('Healthy throughput') };
  const fields: Record<keyof typeof a, string> = {
    cores: t('CPU cores'), ramGiB: t('RAM (GiB)'), diskGiB: t('Disk (GiB)'), reserve: t('Safety margin (%)'),
    idleMilliCores: t('Idle mCPU / tenant'), idleMiB: t('Idle MiB / tenant'), diskMiB: t('Disk MiB / tenant'),
    activeMiB: t('Extra MiB / active tenant'), users: t('Users / active tenant'), rate: t('Requests/s per user'),
    concurrent: t('Concurrent (%)'), daily: t('Daily (%)'), weekly: t('Weekly (%)'), monthly: t('Monthly (%)'),
  };
  const incomplete = !measured.cpuSecondsPerRequest || measured.cpuSamples < 2 || measured.peakMemoryBytes == null ||
    measured.peakDiskBytes == null || !rps;
  return (
    <Card className="mb-4" title={t('Tenant capacity')}>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-ink-2">
        <strong className="text-ink">{t('Measured')}</strong>
        <span>{t('CPU ms / request')} · {fmtNum(measured.cpuSecondsPerRequest == null ? null : measured.cpuSecondsPerRequest * 1000, 4)}</span>
        <span>{t('Peak memory')} · {fmtBytes(measured.peakMemoryBytes)}</span>
        <span>{t('Disk used')} · {fmtBytes(measured.peakDiskBytes)}</span>
        <span>{breakpoint ? t('Healthy throughput') : t('Average rate')} · {fmtNum(rps, 2)} {t('requests/s')}</span>
      </div>
      {incomplete ? (
        <p className="mt-3 text-sm text-warn">{t('A rate and at least two CPU samples plus memory and disk readings are required.')}</p>
      ) : (
        <>
          <details className="my-4 border-y border-line py-3">
            <summary className="cursor-pointer text-sm font-medium text-accent">{t('Edit assumptions and machine size')}</summary>
            <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
              {(Object.keys(fields) as (keyof typeof a)[]).map((k) => (
                <Field key={k} label={fields[k]}>
                  <NumberInput min={0} step="any" value={Number.isFinite(a[k]) ? a[k] : undefined} onChange={(v) => set({ ...a, [k]: v ?? NaN })} />
                </Field>
              ))}
            </div>
          </details>
          {result ? (
            <>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm">
                <strong>{t('Estimated tenants')}</strong>
                <span className="font-medium text-warn">{t('First limit')} · {resources[result.bottleneck]}</span>
              </div>
              <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
                <Stat label={t('Registered')} value={fmtNum(result.registered)} />
                <Stat label={t('Monthly active')} value={fmtNum(result.monthly)} />
                <Stat label={t('Weekly active')} value={fmtNum(result.weekly)} />
                <Stat label={t('Daily active')} value={fmtNum(result.daily)} />
                <Stat label={t('Concurrent')} value={fmtNum(result.concurrent)} tone="good" />
              </div>
              <p className="mt-3 text-xs leading-relaxed text-ink-3">
                {t('Linear estimate for {n} requests/s. Peak memory and used disk are reserved before adding tenant costs. Activity shares use registered tenants.', { n: fmtNum(result.rps, 2) })}{' '}
                {breakpoint ? t('The highest healthy rate caps this estimate.') : t('Validate extrapolated rates with a breakpoint run.')}
              </p>
            </>
          ) : <Alert tone="warn">{t('Check positive inputs, margin below 100% and increasing activity shares up to 100%.')}</Alert>}
        </>
      )}
    </Card>
  );
}
