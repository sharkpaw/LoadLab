import { useState } from 'react';
import { api, errorText } from '../lib/api';
import { t } from '../lib/i18n';
import { SafetyEditor, type Safety } from './SafetyEditor';
import { Alert, Button, Field, Input, KeyValueEditor, NumberInput, Textarea, Toggle, useToast } from './ui';

export interface Site {
  id: string;
  name: string;
  baseUrl: string;
  description: string;
  allowedHosts: string[];
  headers: Record<string, string>;
  variables: Record<string, string>;
  datasets: Record<string, Record<string, unknown>[]>;
  probeUrl?: string | null;
  targets?: { name: string; baseUrl: string; tag: string; marker?: string; weight: number; variables: Record<string, string> }[];
  production?: boolean;
  /** Safety limits in effect, defaults included */
  limits?: Safety;
  safety?: Safety;
  workflowCount?: number;
  runCount?: number;
  lastRunAt?: string | null;
}

export function SiteForm({ site, onSaved, compact }: { site?: Site; onSaved: (s: Site) => void; compact?: boolean }) {
  const toast = useToast();
  const [name, setName] = useState(site?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(site?.baseUrl ?? 'https://');
  const [description, setDescription] = useState(site?.description ?? '');
  const [hosts, setHosts] = useState((site?.allowedHosts ?? []).join(', '));
  const [headers, setHeaders] = useState(site?.headers ?? {});
  const [variables, setVariables] = useState(site?.variables ?? {});
  const [probeUrl, setProbeUrl] = useState(site?.probeUrl ?? '');
  const [targets, setTargets] = useState(JSON.stringify(site?.targets ?? [], null, 2));
  const [datasets, setDatasets] = useState(JSON.stringify(site?.datasets ?? {}, null, 2));
  const [production, setProduction] = useState(site?.production ?? false);
  const [safety, setSafety] = useState<Safety>(site?.safety ?? {});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setError(null);
    let rows: unknown;
    try {
      rows = JSON.parse(targets || '[]');
      if (!Array.isArray(rows)) throw new Error();
    } catch {
      setError(t('Targets must be a JSON array'));
      return;
    }
    let ds: unknown;
    try {
      ds = datasets.trim() ? JSON.parse(datasets) : {};
    } catch {
      setError(t('Datasets are not valid JSON'));
      return;
    }
    const body = {
      name,
      baseUrl: baseUrl.replace(/\/$/, ''),
      description,
      allowedHosts: hosts.split(/[,\s]+/).map((h) => h.trim()).filter(Boolean),
      headers,
      variables,
      datasets: ds,
      targets: rows,
      probeUrl: probeUrl.trim() || null,
      production,
      safety,
    };
    setBusy(true);
    try {
      const s = site ? await api.put<Site>(`/api/sites/${site.id}`, body) : await api.post<Site>('/api/sites', body);
      toast(t('Site saved'), 'good');
      onSaved(s);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && <Alert tone="bad">{error}</Alert>}
      <div className="grid gap-4 md:grid-cols-2">
        <Field label={t('Name')}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Shop (prod)')} />
        </Field>
        <Field label={t('Base URL')} hint={t('Workflow paths like “/path” are appended to this')}>
          <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://example.com" />
        </Field>
      </div>
      <Field label={t('Extra allowed hosts')} hint={t('Tests can only send requests to the base URL host and this list. E.g. api.example.com, *.cdn.example.com')}>
        <Input value={hosts} onChange={(e) => setHosts(e.target.value)} placeholder="api.example.com, cdn.example.com" />
      </Field>
      {compact ? (
        <div>
          <Toggle checked={production} onChange={setProduction} label={t('This is a live system')} />
          <p className="mt-1 text-[11px] text-ink-3">{t('Tests on a live system are slow, short and read-only until you change its limits in the site settings.')}</p>
        </div>
      ) : (
        <>
          <SafetyEditor production={production} value={safety} onProduction={setProduction} onChange={setSafety} />
          <Field label={t('Resource probe URL')} hint={t('Optional JSON or Prometheus endpoint on an allowed host. Keep credentials in worker secrets.')}>
            <Input type="url" value={probeUrl} onChange={(e) => setProbeUrl(e.target.value)} placeholder="https://example.com/metrics" />
          </Field>
          <TargetEditor value={targets} onChange={setTargets} baseUrl={baseUrl} />
          <Field label={t('Description')}>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <div className="grid gap-4 md:grid-cols-2">
            <Field label={t('Default headers')} hint={t('Added to every request (templates allowed)')}>
              <KeyValueEditor value={headers} onChange={setHeaders} keyPlaceholder="Header" />
            </Field>
            <Field label={t('Site variables')} hint={t('Use as {{name}} in workflows (e.g. test account details)')}>
              <KeyValueEditor value={variables} onChange={setVariables} keyPlaceholder={t('name')} />
            </Field>
          </div>
          <Field
            label={t('Datasets (JSON)')}
            hint={t('Each virtual user gets a different row. E.g. {"users":[{"email":"a@x.com","password":"..."}]} → {{data.users.email}}')}
          >
            <Textarea rows={6} value={datasets} onChange={(e) => setDatasets(e.target.value)} />
          </Field>
        </>
      )}
      <div className="flex justify-end">
        <Button variant="primary" loading={busy} onClick={save}>
          {site ? t('Save') : t('Add site')}
        </Button>
      </div>
    </div>
  );
}

type Target = NonNullable<Site['targets']>[number];

function TargetEditor({ value, onChange, baseUrl }: { value: string; onChange: (s: string) => void; baseUrl: string }) {
  const [bulk, setBulk] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  let rows: Target[] = [];
  let invalid = false;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((r) => r && typeof r === 'object' && !Array.isArray(r))) rows = parsed;
    else invalid = true;
  } catch {
    invalid = true;
  }
  const write = (next: Target[]) => onChange(JSON.stringify(next, null, 2));
  const update = (index: number, patch: Partial<Target>) => write(rows.map((r, i) => i === index ? { ...r, ...patch } : r));
  return (
    <section className="space-y-2 rounded-lg border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('Targets')} · {rows.length}</h3>
        <div className="flex gap-2">
          <Button size="sm" disabled={invalid} onClick={() => { setBulk(!bulk); setSelected(null); }}>
            {bulk ? t('Edit rows') : t('Edit as JSON')}
          </Button>
          {!bulk && <Button size="sm" onClick={() => {
            write([{ name: '', baseUrl, tag: '—', weight: 1, variables: {} }, ...rows]);
            setSelected(0);
          }}>{t('Add target')}</Button>}
        </div>
      </div>
      <p className="text-xs text-ink-3">{t('Each VU keeps one weighted target. Allow its host above. Use public variables only. The first 25 names and tags are shown separately.')}</p>
      <p className="text-xs text-ink-3">{t('Optional isolation check: give every target a unique marker. A foreign marker in an HTTP response stops the run.')}</p>
      {bulk ? (
        <Field label={t('Targets (JSON)')}>
          <Textarea rows={10} value={value} onChange={(e) => onChange(e.target.value)} />
          {invalid && <span className="text-xs text-bad">{t('Targets must be a JSON array')}</span>}
        </Field>
      ) : (
        <div className="max-h-[32rem] divide-y divide-line overflow-y-auto">
          {rows.map((r, i) => (
            <div key={i}>
              <button className="flex w-full items-center gap-3 py-2 text-left text-sm" aria-expanded={selected === i} onClick={() => setSelected(selected === i ? null : i)}>
                <strong className="max-w-1/3 truncate">{r.name || t('New target')}</strong>
                <span className="flex-1 truncate text-xs text-ink-3">{r.baseUrl}</span>
                <span className="max-w-1/4 truncate text-accent">{r.tag} × {r.weight ?? 1}</span>
              </button>
              {selected === i && (
                <div className="grid grid-cols-2 gap-2 pb-3 md:grid-cols-4">
                  <Field label={t('Name')}><Input value={r.name ?? ''} onChange={(e) => update(i, { name: e.target.value })} /></Field>
                  <Field label={t('Target tag')}><Input value={r.tag ?? ''} onChange={(e) => update(i, { tag: e.target.value })} /></Field>
                  <Field label={t('Weight')}><NumberInput min={1} value={r.weight} onChange={(weight) => update(i, { weight })} /></Field>
                  <Field label={t('Marker')}><Input value={r.marker ?? ''} onChange={(e) => update(i, { marker: e.target.value || undefined })} /></Field>
                  <Field className="col-span-2" label={t('Base URL')}><Input value={r.baseUrl ?? ''} onChange={(e) => update(i, { baseUrl: e.target.value })} /></Field>
                  <Field className="col-span-2" label={t('Target variables')}><KeyValueEditor value={r.variables ?? {}} onChange={(variables) => update(i, { variables })} /></Field>
                  <Button size="sm" variant="danger" onClick={() => { write(rows.filter((_, j) => i !== j)); setSelected(null); }}>{t('Delete')}</Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
