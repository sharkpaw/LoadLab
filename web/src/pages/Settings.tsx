import { useState } from 'react';
import { Copy, KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { Me } from '../App';
import { api, errorText } from '../lib/api';
import { fmtAgo, fmtDate } from '../lib/format';
import { msg, t } from '../lib/i18n';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Select, useLoad, useToast } from '../components/ui';
import type { Site } from '../components/SiteForm';
import { WebhooksCard } from '../components/Webhooks';
import { AccountSecurity, UsersCard } from '../components/Security';

function CodeBlock({ code }: { code: string }) {
  const toast = useToast();
  return (
    <div className="relative">
      <pre className="overflow-auto rounded-md bg-bg p-3 pr-10 font-mono text-xs text-ink-2">{code}</pre>
      <button
        className="absolute top-2 right-2 rounded p-1 text-ink-3 hover:bg-surface-3 hover:text-ink"
        aria-label={t('Copy')}
        onClick={() => {
          navigator.clipboard.writeText(code);
          toast(t('Copied'));
        }}
      >
        <Copy className="size-3.5" />
      </button>
    </div>
  );
}

const CLIENTS = [
  { key: 'claude', label: 'Claude Code' },
  { key: 'gemini', label: 'Gemini CLI' },
  { key: 'codex', label: 'Codex CLI' },
  { key: 'json', label: msg('Other clients (JSON)') },
  { key: 'url', label: msg('URL only') },
] as const;

type Method = 'oauth' | 'key';

/** Copy-ready setup for common MCP clients, with OAuth sign-in or an API key. */
function ClientSetup({ mcpUrl, tok, oauth }: { mcpUrl: string; tok: string; oauth: boolean }) {
  const [method, setMethod] = useState<Method>(oauth ? 'oauth' : 'key');
  const [client, setClient] = useState<(typeof CLIENTS)[number]['key']>('claude');
  const header = method === 'key' ? ` --header "Authorization: Bearer ${tok}"` : '';
  const entry = method === 'key' ? { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${tok}` } } : { type: 'http', url: mcpUrl };
  const code = {
    claude: `claude mcp add --transport http loadlab ${mcpUrl}${header}`,
    gemini: `gemini mcp add --transport http loadlab ${mcpUrl}${header}`,
    // Codex reads a bearer token only from an environment variable; without one it starts the OAuth sign-in itself.
    codex:
      method === 'key'
        ? `export LOADLAB_MCP_TOKEN=${tok}\ncodex mcp add loadlab --url ${mcpUrl} --bearer-token-env-var LOADLAB_MCP_TOKEN`
        : `codex mcp add loadlab --url ${mcpUrl}`,
    json: JSON.stringify({ mcpServers: { loadlab: entry } }, null, 2),
    url: method === 'key' ? `${mcpUrl}?token=${tok}` : mcpUrl,
  }[client];
  const methods: { key: Method; label: string; hint: string }[] = [
    { key: 'oauth', label: t('Sign in with OAuth'), hint: t('Recommended. No key to copy: the client opens LoadLab in your browser, you sign in and approve it.') },
    { key: 'key', label: t('API key'), hint: t('For clients without OAuth support or for scripts. Create a key above.') },
  ];
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t('Authentication method')}>
        {methods.map((m) => {
          const disabled = m.key === 'oauth' && !oauth;
          return (
            <button
              key={m.key}
              role="radio"
              aria-checked={method === m.key}
              disabled={disabled}
              onClick={() => setMethod(m.key)}
              className={`rounded-md border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${method === m.key ? 'border-accent bg-accent/10' : 'border-line hover:border-line-strong hover:bg-surface-2'}`}
            >
              <div className="text-sm font-medium">{m.label}</div>
              <div className="mt-0.5 text-[11px] leading-snug text-ink-3">{m.hint}</div>
            </button>
          );
        })}
      </div>
      {!oauth && <p className="text-xs text-warn">{t('OAuth is off: it needs an HTTPS PUBLIC_URL (or localhost) and MCP_OAUTH=true.')}</p>}
      <div>
        <div className="mb-2 flex flex-wrap gap-1">
          {CLIENTS.map((c) => (
            <button
              key={c.key}
              onClick={() => setClient(c.key)}
              className={`rounded-md px-2.5 py-1 text-xs transition-colors ${client === c.key ? 'bg-surface-3 text-ink' : 'text-ink-3 hover:bg-surface-2 hover:text-ink'}`}
            >
              {t(c.label)}
            </button>
          ))}
        </div>
        <CodeBlock code={code} />
        {client === 'codex' && method === 'key' && <p className="mt-1.5 text-xs text-ink-3">{t('Codex reads the key from LOADLAB_MCP_TOKEN when it starts. Add the export line to your shell profile.')}</p>}
        {client === 'codex' && method === 'oauth' && <p className="mt-1.5 text-xs text-ink-3">{t('Codex detects OAuth and opens LoadLab in your browser to sign in. To sign in again later, run “codex mcp login loadlab”.')}</p>}
        {client === 'json' && <p className="mt-1.5 text-xs text-ink-3">{t('For Cursor, VS Code, Windsurf and most other clients. Some use “serverUrl” or “httpUrl” instead of “url”.')}</p>}
        {client === 'url' && method === 'key' && <p className="mt-1.5 text-xs text-warn">{t('For clients that cannot send headers (e.g. ChatGPT connectors). The key is part of the URL, so keep it private.')}</p>}
        {client === 'url' && method === 'oauth' && <p className="mt-1.5 text-xs text-ink-3">{t('Paste this URL into clients that only ask for a server address (e.g. ChatGPT or Claude.ai connectors); they start the sign-in themselves.')}</p>}
      </div>
    </div>
  );
}

const SCOPES = [
  { value: 'read', label: msg('Read only'), hint: msg('View sites, plans, runs and results. Nothing can be started or changed.') },
  { value: 'run', label: msg('Start tests'), hint: msg('Read, plus start and stop the tests that already exist.') },
  { value: 'manage', label: msg('Manage'), hint: msg('Start tests, plus edit sites, workflows, plans and safety limits. MCP drafts need this.') },
  { value: 'admin', label: msg('Admin'), hint: msg('Everything, including users, API keys and data cleanup.') },
] as const;
const EXPIRY = [
  { value: '', label: msg('Never expires') },
  { value: '30', label: msg('30 days') },
  { value: '90', label: msg('90 days') },
  { value: '365', label: msg('1 year') },
];
const DAY = 24 * 3600 * 1000;

function ApiKeys({ onCreated }: { onCreated: (token: string) => void }) {
  const toast = useToast();
  const tokens = useLoad(() => api.get<any[]>('/api/tokens'));
  const sites = useLoad(() => api.get<Site[]>('/api/sites'));
  const [form, setForm] = useState({ name: '', scope: 'manage', siteId: '', days: '' });
  const [created, setCreated] = useState<string | null>(null);
  const scope = SCOPES.find((s) => s.value === form.scope)!;

  const act = async (fn: () => Promise<any>) => {
    try {
      const r = await fn();
      if (r?.token) {
        setCreated(r.token);
        onCreated(r.token);
      }
      tokens.reload();
      return true;
    } catch (e) {
      toast(errorText(e), 'bad');
      return false;
    }
  };
  const create = async () => {
    const done = await act(() =>
      api.post('/api/tokens', {
        name: form.name || 'MCP',
        scope: form.scope,
        siteIds: form.siteId && form.scope !== 'admin' ? [form.siteId] : null,
        expiresAt: form.days ? new Date(Date.now() + Number(form.days) * DAY).toISOString() : null,
      }),
    );
    if (done) setForm({ ...form, name: '' });
  };

  return (
    <Card title={<span className="inline-flex items-center gap-2"><KeyRound className="size-4 text-accent" /> {t('API keys')}</span>}>
      <div className="space-y-4">
        <div className="grid gap-2 sm:grid-cols-2">
          <Input className="sm:col-span-2" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label={t('Name')} placeholder={t('Key name (e.g. Cursor, Gemini CLI)')} />
          <Field label={t('Scope')} hint={t(scope.hint)}>
            <Select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })} options={SCOPES.map((s) => ({ value: s.value, label: t(s.label) }))} />
          </Field>
          <Field label={t('Site')} hint={form.scope === 'admin' ? t('Admin keys always cover every site.') : undefined}>
            <Select
              value={form.scope === 'admin' ? '' : form.siteId}
              disabled={form.scope === 'admin'}
              onChange={(e) => setForm({ ...form, siteId: e.target.value })}
              options={[{ value: '', label: t('All sites') }, ...(sites.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
            />
          </Field>
          <Field label={t('Expiry')}>
            <Select value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value })} options={EXPIRY.map((x) => ({ value: x.value, label: t(x.label) }))} />
          </Field>
          <div className="flex items-end justify-end">
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={create}>
              {t('Create')}
            </Button>
          </div>
        </div>
        {created && (
          <Alert tone="good" title={t('Key created — it is shown only once')}>
            <code className="break-all">{created}</code>
          </Alert>
        )}
        <ul className="divide-y divide-line/60 rounded-md border border-line">
          {(tokens.data ?? []).map((tk) => {
            const expired = tk.expiresAt && new Date(tk.expiresAt) <= new Date();
            const limited = tk.siteIds?.map((id: string) => sites.data?.find((s) => s.id === id)?.name ?? t('deleted site')).join(', ');
            return (
              <li key={tk.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                <span className="font-medium">{tk.name}</span>
                <code className="text-xs text-ink-3">{tk.prefix}…</code>
                <Badge tone={tk.scope === 'admin' ? 'warn' : 'neutral'}>{t(SCOPES.find((s) => s.value === tk.scope)?.label ?? tk.scope)}</Badge>
                {limited && <Badge>{limited}</Badge>}
                {tk.expiresAt && <Badge tone={expired ? 'bad' : 'neutral'}>{expired ? t('expired') : t('until {date}', { date: fmtDate(tk.expiresAt) })}</Badge>}
                <span className="ml-auto text-xs text-ink-3">{tk.lastUsedAt ? t('last used {ago}', { ago: fmtAgo(tk.lastUsedAt) }) : t('never used')}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t('Replace key')}
                  title={t('Replace key')}
                  onClick={() => {
                    if (confirm(t('Create a new secret for this key? The old one keeps working for 24 hours.'))) void act(() => api.post(`/api/tokens/${tk.id}/rotate`, { overlapSec: 86400 }));
                  }}
                >
                  <RefreshCw className="size-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t('Delete')}
                  onClick={() => {
                    if (confirm(t('Revoke this key?'))) void act(() => api.del(`/api/tokens/${tk.id}`));
                  }}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </li>
            );
          })}
          {!tokens.data?.length && <li className="px-3 py-3 text-sm text-ink-3">{t('No keys yet.')}</li>}
        </ul>
      </div>
    </Card>
  );
}

export default function SettingsPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const [created, setCreated] = useState<string | null>(null);
  const mcpUrl = `${me.publicUrl}/mcp`;
  const tok = created ?? '<API_KEY>';

  return (
    <>
      <PageHeader title={t('Settings & MCP')} subtitle={t('Account security, dashboard users and the MCP connection for AI agents')} />
      <div className="grid gap-4 xl:grid-cols-2">
        <AccountSecurity me={me} onChange={onChange} />
        <UsersCard me={me} />
        <ApiKeys onCreated={setCreated} />

        <Card title={t('MCP connection')}>
          <div className="space-y-4 text-sm">
            <Field label={t('Server URL (Streamable HTTP)')}>
              <CodeBlock code={mcpUrl} />
            </Field>
            <p className="text-xs text-ink-3">{t('Works with any MCP client that supports Streamable HTTP: Claude, Gemini, ChatGPT, Cursor, VS Code, Windsurf and others.')}</p>
            <ClientSetup mcpUrl={mcpUrl} tok={tok} oauth={me.mcpOAuth} />
            <div className="flex items-center gap-2 text-xs text-ink-3">
              {t('Starting tests over MCP:')}
              {me.mcpAllowRun ? <Badge tone="warn">{t('on (MCP_ALLOW_RUN=true)')}</Badge> : <Badge tone="good">{t('off — drafts are started from the dashboard')}</Badge>}
            </div>
          </div>
        </Card>

        <WebhooksCard />

        <Card title={t('Example prompts')} className="xl:col-span-2">
          <ul className="list-disc space-y-1.5 pl-5 text-sm text-ink-2">
            <li>{t('“Inspect my shop’s home page and draft a workflow that opens a random product, where 30% sign in and 10% add to cart; verify it with a debug run.”')}</li>
            <li>{t('“Create a shared ‘Sign in’ module that uses the email/password from the data.users dataset.”')}</li>
            <li>{t('“Draft a breakpoint test with these workflows in a 70/30 mix, stopping at p95 1 s or 2% errors.”')}</li>
            <li>{t('“Compare the last two stress tests; which step got slower?”')}</li>
            <li>{t('“How much disk and memory is the LoadLab server using?”')}</li>
          </ul>
        </Card>
      </div>
    </>
  );
}
