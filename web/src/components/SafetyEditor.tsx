import { useState } from 'react';
import { msg, t } from '../lib/i18n';
import { Button, Field, Input, NumberInput, Select, Toggle } from './ui';

export interface Hours {
  timeZone: string;
  start: string;
  end: string;
  days?: number[];
}
export interface Safety {
  maxRate?: number | null;
  maxVus?: number | null;
  maxDurationSec?: number | null;
  hours?: Hours | null;
  safeMethodsOnly?: boolean;
  allowedWrites?: { method: string; path: string }[];
  stopErrorRate?: number | null;
}

/** Same values as PRODUCTION_DEFAULTS on the server. */
const DEFAULTS = { maxRate: 10, maxVus: 10, maxDurationSec: 600, stopErrorRate: 0.05, safeMethodsOnly: true };
const DAYS = [msg('Mon'), msg('Tue'), msg('Wed'), msg('Thu'), msg('Fri'), msg('Sat'), msg('Sun')];

/** Safety limits of a site. An empty field means the production default, or no limit on other sites. */
export function SafetyEditor({ production, value, onProduction, onChange }: { production: boolean; value: Safety; onProduction: (v: boolean) => void; onChange: (v: Safety) => void }) {
  const [zones] = useState(() => {
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return [...new Set([own, 'UTC', ...Intl.supportedValuesOf('timeZone')])].map((z) => ({ value: z, label: z }));
  });
  const set = (patch: Safety) => onChange({ ...value, ...patch });
  const placeholder = (k: 'maxRate' | 'maxVus' | 'maxDurationSec') => (production ? t('{n} (default)', { n: DEFAULTS[k] }) : t('no limit'));
  const { hours } = value;
  const readOnly = value.safeMethodsOnly ?? production;
  const writes = value.allowedWrites ?? [];
  return (
    <section className="space-y-3 rounded-lg border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('Safety limits')}</h3>
        <Toggle checked={production} onChange={onProduction} label={t('This is a live system')} />
      </div>
      <p className="text-xs text-ink-3">
        {production
          ? t('Tests are slow, short and read-only by default. Every test keeps to these limits, whether it is started here, over the API or on a schedule.')
          : t('Every test keeps to these limits, whether it is started here, over the API or on a schedule. Turn on “live system” for safe defaults.')}
      </p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Field label={t('Requests per second')}>
          <NumberInput min={1} value={value.maxRate} placeholder={placeholder('maxRate')} onChange={(maxRate) => set({ maxRate })} />
        </Field>
        <Field label={t('Virtual users')}>
          <NumberInput min={1} value={value.maxVus} placeholder={placeholder('maxVus')} onChange={(maxVus) => set({ maxVus })} />
        </Field>
        <Field label={t('Duration (s)')}>
          <NumberInput min={1} value={value.maxDurationSec} placeholder={placeholder('maxDurationSec')} onChange={(maxDurationSec) => set({ maxDurationSec })} />
        </Field>
        <Field label={t('Stop above error rate (%)')}>
          <NumberInput
            min={0}
            max={100}
            step="any"
            value={value.stopErrorRate == null ? undefined : Math.round(value.stopErrorRate * 1e6) / 1e4}
            placeholder={production ? t('{n} (default)', { n: DEFAULTS.stopErrorRate * 100 }) : t('no limit')}
            onChange={(v) => set({ stopErrorRate: v === undefined ? undefined : v / 100 })}
          />
        </Field>
      </div>

      <Toggle checked={readOnly} onChange={(safeMethodsOnly) => set({ safeMethodsOnly })} label={t('Only GET and HEAD requests')} />
      {readOnly && (
        <div className="space-y-2">
          <p className="text-xs text-ink-3">{t('Exceptions, for example the sign-in address. The whole path must match; * stands for one part of the path.')}</p>
          {writes.map((w, i) => (
            <div key={i} className="flex gap-2">
              <Select
                className="w-28"
                aria-label={t('Method')}
                value={w.method}
                onChange={(e) => set({ allowedWrites: writes.map((x, j) => (j === i ? { ...x, method: e.target.value } : x)) })}
                options={['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].map((m) => ({ value: m, label: m }))}
              />
              <Input className="flex-1" aria-label={t('Path')} placeholder="/login" value={w.path} onChange={(e) => set({ allowedWrites: writes.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)) })} />
              <Button size="sm" variant="ghost" onClick={() => set({ allowedWrites: writes.filter((_, j) => j !== i) })}>
                {t('Delete')}
              </Button>
            </div>
          ))}
          <Button size="sm" onClick={() => set({ allowedWrites: [...writes, { method: 'POST', path: '/' }] })}>
            {t('Add exception')}
          </Button>
        </div>
      )}

      <Toggle checked={!!hours} onChange={(on) => set({ hours: on ? { timeZone: zones[0].value, start: '01:00', end: '05:00' } : undefined })} label={t('Only at certain hours')} />
      {hours && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Field label={t('From')}>
              <Input type="time" value={hours.start} onChange={(e) => set({ hours: { ...hours, start: e.target.value } })} />
            </Field>
            <Field label={t('Until')}>
              <Input type="time" value={hours.end} onChange={(e) => set({ hours: { ...hours, end: e.target.value } })} />
            </Field>
            <Field className="col-span-2" label={t('Time zone')}>
              <Select value={hours.timeZone} onChange={(e) => set({ hours: { ...hours, timeZone: e.target.value } })} options={zones} />
            </Field>
          </div>
          <div className="flex flex-wrap gap-3">
            {DAYS.map((d, i) => {
              const all = [1, 2, 3, 4, 5, 6, 7];
              const days = hours.days ?? all;
              return (
                <Toggle
                  key={d}
                  checked={days.includes(i + 1)}
                  onChange={(on) => {
                    const next = on ? [...days, i + 1].sort() : days.filter((x) => x !== i + 1);
                    if (next.length) set({ hours: { ...hours, days: next.length === 7 ? undefined : next } });
                  }}
                  label={t(d)}
                />
              );
            })}
          </div>
          <p className="text-xs text-ink-3">{t('A test must fit into these hours; one that still runs when they end is stopped. Hours over midnight belong to the day they start.')}</p>
        </div>
      )}
    </section>
  );
}
