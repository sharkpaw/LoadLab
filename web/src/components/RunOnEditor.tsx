import { Link } from 'react-router-dom';
import { Laptop, Server, ServerCog } from 'lucide-react';
import { api } from '../lib/api';
import { fmtNum } from '../lib/format';
import { t, tServer } from '../lib/i18n';
import { TestServerStatus, type TestServer } from '../pages/TestServers';
import { Alert, Field, NumberInput, Select, useLoad } from './ui';

export interface RunOn {
  loadlab?: boolean;
  testServers?: string[];
  label?: string;
  count?: number;
}

interface Props {
  value: RunOn | undefined;
  workers: number | undefined;
  onChange: (runOn: RunOn | undefined, workers: number | undefined) => void;
  /** Why the test could not start there right now */
  problems: string[];
  workersOnline: number | undefined;
}

/** Where the load of a plan comes from. Without a choice it is LoadLab itself. */
export function RunOnEditor({ value, workers, onChange, problems, workersOnline }: Props) {
  const servers = useLoad(() => api.get<TestServer[]>('/api/test-servers'), [], 10_000);
  const list = servers.data ?? [];
  const labels = [...new Set(list.flatMap((s) => s.labels))].sort();
  const own = !value || !!value.loadlab;
  const chosen = value?.testServers ?? [];
  const byLabel = value?.label !== undefined;
  const places = (own ? (workers ?? 1) : 0) + (byLabel ? (value.count ?? 1) : chosen.length);

  const set = (next: RunOn, w = workers) => {
    const clean: RunOn = { ...(next.loadlab ? { loadlab: true } : {}), ...(next.label !== undefined ? { label: next.label, ...(next.count && next.count > 1 ? { count: next.count } : {}) } : next.testServers?.length ? { testServers: next.testServers } : {}) };
    const others = clean.label !== undefined || !!clean.testServers;
    // only LoadLab itself is the default, which needs no entry
    onChange(others ? clean : undefined, w);
  };
  const toggle = (id: string, on: boolean) => set({ loadlab: own, testServers: on ? [...chosen, id] : chosen.filter((x) => x !== id) });

  return (
    <div className="space-y-3">
      <div className="rounded-md border border-line px-3 py-2">
        <label className="flex items-center gap-2.5 text-sm">
          <input type="checkbox" checked={own} disabled={own && !chosen.length && !byLabel} onChange={(e) => set({ ...value, loadlab: e.target.checked })} />
          <ServerCog className="size-4 text-ink-3" />
          <span className="flex-1 font-medium">{t('LoadLab itself')}</span>
        </label>
        {own && (
          <Field className="mt-2 pl-6" label={t('Workers')} hint={t('Split the test across several workers when one worker’s CPU is the limit. {online} online.', { online: workersOnline ?? '?' })}>
            <NumberInput min={1} max={32} value={workers} onChange={(v) => onChange(value, v && v > 1 ? v : undefined)} placeholder="1" />
          </Field>
        )}
      </div>

      {labels.length > 0 && (
        <Select
          aria-label={t('How test servers are chosen')}
          value={byLabel ? 'label' : 'list'}
          onChange={(e) => set(e.target.value === 'label' ? { loadlab: value?.loadlab, label: labels[0] } : { loadlab: true })}
          options={[
            { value: 'list', label: t('Choose test servers') },
            { value: 'label', label: t('Any free test servers with a label') },
          ]}
        />
      )}
      {byLabel ? (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('Label')}>
            <Select value={value.label} onChange={(e) => set({ ...value, label: e.target.value })} options={[...new Set([value.label!, ...labels])].map((l) => ({ value: l, label: l }))} />
          </Field>
          <Field label={t('How many')}>
            <NumberInput min={1} max={31} value={value.count} onChange={(v) => set({ ...value, count: v })} placeholder="1" />
          </Field>
        </div>
      ) : (
        list.map((s) => {
          const Icon = s.kind === 'computer' ? Laptop : Server;
          return (
            <label key={s.id} className="flex items-center gap-2.5 rounded-md border border-line px-3 py-2 text-sm">
              <input type="checkbox" checked={chosen.includes(s.id)} onChange={(e) => toggle(s.id, e.target.checked)} />
              <Icon className="size-4 shrink-0 text-ink-3" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{s.name}</span>
                <span className="block truncate text-xs text-ink-3">{[s.location, s.maxVus && t('up to {n} users', { n: fmtNum(s.maxVus) })].filter(Boolean).join(' · ')}</span>
              </span>
              <TestServerStatus status={s.status} />
            </label>
          );
        })
      )}
      {chosen.some((id) => servers.data && !list.some((s) => s.id === id)) && (
        <button type="button" className="text-xs text-accent hover:underline" onClick={() => set({ loadlab: own, testServers: chosen.filter((id) => list.some((s) => s.id === id)) })}>
          {t('Take removed test servers out of this plan')}
        </button>
      )}
      {places > 1 && <p className="text-xs text-ink-3">{t('The load is split into {n} equal shares, which start at the same moment.', { n: places })}</p>}
      {problems.length > 0 && <Alert tone="warn">{problems.map(tServer).join('\n')}</Alert>}
      <p className="text-xs">
        <Link to="/test-servers" className="text-accent hover:underline">
          {list.length ? t('Test servers') : t('Add a computer or another server →')}
        </Link>
      </p>
    </div>
  );
}
