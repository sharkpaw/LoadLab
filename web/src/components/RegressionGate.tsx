import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { fmtNum } from '../lib/format';
import { t } from '../lib/i18n';
import { Alert, Button, Field, NumberInput, PassBadge } from './ui';

const defaults = { p95Pct: 10, errorPoints: 0.5, cpuPct: 15, memoryPct: 10 };
type Result = {
  baselineId: string;
  passed: boolean;
  checks: { key: string; passed: boolean; delta: number | null; missing: boolean }[];
};

export function RegressionGate({ id }: { id: string }) {
  const [limits, setLimits] = useState(defaults);
  const [result, setResult] = useState<Result>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const fields = {
    p95Pct: t('p95 increase (%)'), errorPoints: t('Error increase (pp)'),
    cpuPct: t('CPU / request (%)'), memoryPct: t('Peak memory (%)'),
  };
  const check = async () => {
    setBusy(true);
    setError(false);
    setResult(undefined);
    try {
      setResult(await api.post<Result>('/api/runs/' + id + '/gate', limits));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="mb-4 rounded-lg border border-line bg-surface p-4">
      <summary className="cursor-pointer text-sm font-semibold">{t('Regression gate')} {result && <PassBadge passed={result.passed} />}</summary>
      <p className="my-3 text-xs text-ink-3">{t('Maximum increases over the site baseline. Missing measurements fail the check.')}</p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {(Object.keys(fields) as (keyof typeof fields)[]).map((key, i) => {
          const row = result?.checks[i];
          return (
            <Field label={fields[key]} key={key}>
              <NumberInput disabled={busy} value={Number.isFinite(limits[key]) ? limits[key] : undefined} min={0} step="any" onChange={(v) => {
                setResult(undefined);
                setLimits({ ...limits, [key]: v ?? NaN });
              }} />
              {row && <div className={row.passed ? 'mt-1 text-good' : 'mt-1 text-bad'}>
                {row.missing ? t('No measurement') : row.delta == null ? t('Zero baseline') : fmtNum(row.delta, 2) + (key === 'errorPoints' ? ' ' + t('pp') : '%')}
              </div>}
            </Field>
          );
        })}
      </div>
      <div className="my-2 flex flex-wrap items-center gap-3 text-sm">
        <Button loading={busy} onClick={check}>{t('Check regression')}</Button>
        {result && <Link className="text-accent" to={'/runs/' + result.baselineId}>{t('View baseline')}</Link>}
      </div>
      {error && <Alert tone="warn">{t('Check the limits and mark another completed run as the site baseline.')}</Alert>}
    </details>
  );
}
