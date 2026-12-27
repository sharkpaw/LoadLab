import { useState } from 'react';
import { ChevronDown, KeyRound, Plus, Send, Trash2, Webhook as WebhookIcon } from 'lucide-react';
import { api, errorText } from '../lib/api';
import { fmtAgo } from '../lib/format';
import { msg, t } from '../lib/i18n';
import type { Site } from './SiteForm';
import { Alert, Badge, Button, Card, Field, Input, Modal, Select, Toggle, useLoad, useToast } from './ui';

const EVENTS = [
  { value: 'run.started', label: msg('Test started') },
  { value: 'run.finished', label: msg('Test finished or stopped') },
  { value: 'run.failed', label: msg('Test failed') },
  { value: 'run.isolation', label: msg('Data of another target seen') },
  { value: 'run.regression', label: msg('Slower or more errors than the baseline') },
] as const;
const eventLabel = (e: string) => t(EVENTS.find((x) => x.value === e)?.label ?? e);

interface Webhook {
  id: string;
  name: string;
  url: string;
  events: string[];
  siteId: string | null;
  enabled: boolean;
}

const DELIVERY = {
  pending: { tone: 'warn', label: msg('waiting') },
  delivered: { tone: 'good', label: msg('delivered') },
  failed: { tone: 'bad', label: msg('gave up') },
} as const;

function Deliveries({ id }: { id: string }) {
  const { data } = useLoad(() => api.get<any[]>(`/api/webhooks/${id}/deliveries`), [id], 5000);
  if (!data?.length) return <p className="pt-2 text-xs text-ink-3">{t('Nothing sent yet.')}</p>;
  return (
    <ul className="space-y-1 pt-2 text-xs">
      {data.slice(0, 10).map((d) => {
        const s = DELIVERY[d.status as keyof typeof DELIVERY];
        return (
          <li key={d.id} className="flex flex-wrap items-center gap-2">
            <Badge tone={s.tone}>{t(s.label)}</Badge>
            <span>{d.event === 'ping' ? t('Trial message') : eventLabel(d.event)}</span>
            <span className="text-ink-3">{fmtAgo(d.createdAt)}</span>
            {d.attempts > 1 && <span className="text-ink-3">{t('{n} attempts', { n: d.attempts })}</span>}
            {d.error && <span className="break-all text-bad">{d.error}</span>}
          </li>
        );
      })}
    </ul>
  );
}

export function WebhooksCard() {
  const toast = useToast();
  const hooks = useLoad(() => api.get<Webhook[]>('/api/webhooks'));
  const sites = useLoad(() => api.get<Site[]>('/api/sites'));
  const empty = { name: '', url: 'https://', events: ['run.finished', 'run.failed', 'run.isolation', 'run.regression'] as string[], siteId: '' };
  const [form, setForm] = useState<typeof empty | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (fn: () => Promise<any>, done?: string) => {
    try {
      const r = await fn();
      if (r?.secret) setSecret(r.secret);
      if (done) toast(done, 'good');
      hooks.reload();
    } catch (e) {
      toast(errorText(e), 'bad');
    }
  };
  const create = async () => {
    setError(null);
    try {
      const r = await api.post('/api/webhooks', { ...form, siteId: form!.siteId || null });
      setSecret(r.secret);
      setForm(null);
      hooks.reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Card
      title={<span className="inline-flex items-center gap-2"><WebhookIcon className="size-4 text-accent" /> {t('Webhooks')}</span>}
      actions={
        <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => (setForm(empty), setError(null))}>
          {t('Add webhook')}
        </Button>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-ink-3">{t('Sends a signed summary to another system when a test starts, ends or gets worse. It never contains response bodies.')}</p>
        {secret && (
          <Alert tone="good" title={t('Signing secret — it is shown only once')}>
            <code className="break-all">{secret}</code>
          </Alert>
        )}
        <ul className="divide-y divide-line/60 rounded-md border border-line">
          {(hooks.data ?? []).map((w) => (
            <li key={w.id} className="px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <button className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={open === w.id} onClick={() => setOpen(open === w.id ? null : w.id)}>
                  <ChevronDown className={`size-3.5 shrink-0 text-ink-3 transition-transform ${open === w.id ? '' : '-rotate-90'}`} />
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{w.name}</span>
                    <span className="block truncate font-mono text-xs text-ink-3">{w.url}</span>
                  </span>
                </button>
                {w.siteId && <Badge>{sites.data?.find((s) => s.id === w.siteId)?.name}</Badge>}
                <Toggle checked={w.enabled} onChange={(enabled) => void act(() => api.put(`/api/webhooks/${w.id}`, { enabled }))} label={<span className="sr-only">{t('On')}</span>} />
                <Button size="sm" variant="ghost" aria-label={t('Send a trial message')} title={t('Send a trial message')} onClick={() => (setOpen(w.id), void act(() => api.post(`/api/webhooks/${w.id}/test`), t('Trial message queued')))}>
                  <Send className="size-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t('New signing secret')}
                  title={t('New signing secret')}
                  onClick={() => {
                    if (confirm(t('Create a new signing secret? The receiver has to use it from now on.'))) void act(() => api.post(`/api/webhooks/${w.id}/secret`));
                  }}
                >
                  <KeyRound className="size-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t('Delete')}
                  onClick={() => {
                    if (confirm(t('Delete this webhook?'))) void act(() => api.del(`/api/webhooks/${w.id}`));
                  }}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
              {open === w.id && (
                <div className="mt-2 border-t border-line/60 pt-2">
                  <p className="text-xs text-ink-2">{w.events.map(eventLabel).join(' · ')}</p>
                  <Deliveries id={w.id} />
                </div>
              )}
            </li>
          ))}
          {!hooks.data?.length && <li className="px-3 py-3 text-sm text-ink-3">{t('No webhooks yet.')}</li>}
        </ul>
      </div>
      <Modal
        open={!!form}
        onClose={() => setForm(null)}
        title={t('New webhook')}
        footer={
          <Button variant="primary" onClick={create} disabled={!form?.name.trim() || !form.events.length}>
            {t('Add')}
          </Button>
        }
      >
        {form && (
          <div className="space-y-3">
            {error && <Alert tone="bad">{error}</Alert>}
            <Field label={t('Name')}>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label={t('Address')} hint={t('HTTPS and a public host. Addresses inside the server’s own network are refused.')}>
              <Input type="url" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://example.com/hooks/loadlab" />
            </Field>
            <Field label={t('Site')}>
              <Select value={form.siteId} onChange={(e) => setForm({ ...form, siteId: e.target.value })} options={[{ value: '', label: t('All sites') }, ...(sites.data ?? []).map((s) => ({ value: s.id, label: s.name }))]} />
            </Field>
            <div className="space-y-2">
              <div className="text-xs font-medium text-ink-2">{t('Events')}</div>
              {EVENTS.map((e) => (
                <div key={e.value}>
                  <Toggle checked={form.events.includes(e.value)} onChange={(on) => setForm({ ...form, events: on ? [...form.events, e.value] : form.events.filter((x) => x !== e.value) })} label={t(e.label)} />
                </div>
              ))}
            </div>
          </div>
        )}
      </Modal>
    </Card>
  );
}
