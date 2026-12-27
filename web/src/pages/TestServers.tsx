import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, KeyRound, Laptop, Pencil, Plus, Server, ServerCog, Trash2 } from 'lucide-react';
import { api, errorText } from '../lib/api';
import { fmtAgo, fmtBytes, fmtMs, fmtNum, fmtPct } from '../lib/format';
import { msg, t } from '../lib/i18n';
import { Alert, Badge, Button, Card, Empty, Field, Input, Loading, Modal, PageHeader, Tabs, cx, useLoad, useToast } from '../components/ui';
import type { Site } from '../components/SiteForm';

export interface TestServer {
  id: string;
  name: string;
  kind: 'computer' | 'server';
  location: string;
  labels: string[];
  status: 'waiting' | 'offline' | 'outdated' | 'busy' | 'paused' | 'idle';
  online: boolean;
  pairingExpiresAt: string | null;
  version: string | null;
  platform: string | null;
  cores: number | null;
  totalCores: number | null;
  cpuPct: number | null;
  memTotal: number | null;
  memUsed: number | null;
  maxVus: number | null;
  latencyMs: number | null;
  hosts: { host: string; private: boolean }[];
  run: { id: string; name: string } | null;
  lastSeenAt: string | null;
}
type NewTestServer = TestServer & { code: string | null; publicUrl: string; image: string };

const STATUS = {
  waiting: { tone: 'warn', label: msg('not connected yet') },
  offline: { tone: 'bad', label: msg('offline') },
  outdated: { tone: 'bad', label: msg('needs an update') },
  busy: { tone: 'accent', label: msg('running a test') },
  paused: { tone: 'warn', label: msg('paused') },
  idle: { tone: 'good', label: msg('free') },
} as const;

export function TestServerStatus({ status }: { status: TestServer['status'] }) {
  return <Badge tone={STATUS[status].tone}>{t(STATUS[status].label)}</Badge>;
}

function CopyField({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-md border border-line bg-bg p-3 pr-11 font-mono text-xs whitespace-pre-wrap break-all text-ink">{text}</pre>
      <button
        type="button"
        className="absolute top-1.5 right-1.5 grid size-7 place-items-center rounded text-ink-3 hover:bg-surface-3 hover:text-ink"
        aria-label={label}
        title={label}
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          });
        }}
      >
        {done ? <Check className="size-4 text-good" /> : <Copy className="size-4" />}
      </button>
    </div>
  );
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function serverCommand(s: NewTestServer, hosts: string) {
  const plainHttp = s.publicUrl.startsWith('http:') ? ' -e LOADLAB_ALLOW_HTTP=true' : '';
  return `docker run -d --name loadlab-test-server --restart unless-stopped --stop-timeout 60 --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp:mode=1777,size=512m --ulimit nofile=65535:65535 --sysctl net.ipv4.ip_local_port_range='1024 65535' -v loadlab-test-server:/data -e LOADLAB_URL=${quote(s.publicUrl)} -e LOADLAB_PAIRING_CODE=${s.code} -e ALLOWED_HOSTS=${quote(hosts)}${plainHttp} ${s.image} bun src/agent.ts`;
}

function composeFile(s: NewTestServer, hosts: string) {
  return `services:
  loadlab-test-server:
    image: ${s.image}
    command: ["bun", "src/agent.ts"]
    restart: unless-stopped
    stop_grace_period: 60s
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    tmpfs: ["/tmp:mode=1777,size=512m"]
    ulimits: { nofile: { soft: 65535, hard: 65535 } }
    sysctls: { net.ipv4.ip_local_port_range: "1024 65535", net.ipv4.tcp_tw_reuse: "1" }
    healthcheck:
      # touched whenever LoadLab has answered
      test: ["CMD-SHELL", "find /tmp/loadlab/alive -mmin -2 | grep -q ."]
      interval: 30s
    volumes: ["key:/data"]
    environment:
      LOADLAB_URL: ${JSON.stringify(s.publicUrl)}
      LOADLAB_PAIRING_CODE: ${JSON.stringify(s.code)}
      ALLOWED_HOSTS: ${JSON.stringify(hosts)}${s.publicUrl.startsWith('http:') ? '\n      LOADLAB_ALLOW_HTTP: "true"' : ''}
volumes:
  key:`;
}

const siteHosts = (sites: Site[] | null) => [...new Set((sites ?? []).flatMap((s) => [new URL(s.baseUrl).hostname, ...(s.allowedHosts ?? [])]))].join(', ');

/** Shows how to connect the machine and waits until it has done so. */
function ConnectSteps({ server, onDone }: { server: NewTestServer; onDone: () => void }) {
  const sites = useLoad(() => api.get<Site[]>('/api/sites'));
  const now = useLoad(() => api.get<TestServer>(`/api/test-servers/${server.id}`), [server.id], 2000);
  const [hosts, setHosts] = useState<string | null>(null);
  const [form, setForm] = useState<'run' | 'compose'>('run');
  const allowed = hosts ?? siteHosts(sites.data);
  // a new code for a connected machine: it is done when the code is used up
  const connected = now.data ? !now.data.pairingExpiresAt && now.data.online : false;
  const minutes = Math.max(0, Math.ceil((Date.parse(server.pairingExpiresAt!) - Date.now()) / 60_000));

  if (connected) {
    return (
      <div className="space-y-4">
        <Alert tone="good" title={t('“{name}” is connected', { name: server.name })}>
          {t('Choose it under “Where it runs” in a test plan.')}
        </Alert>
        <Button variant="primary" onClick={onDone}>
          {t('Done')}
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-4 text-sm">
      {server.kind === 'computer' ? (
        <>
          <ol className="list-decimal space-y-3 pl-5 text-ink-2">
            <li>{t('Install the LoadLab app on that computer and open it.')}</li>
            <li>
              {t('If this is that computer, connect it with one click:')}
              <div className="mt-2">
                <a
                  className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3.5 text-sm font-medium text-white hover:bg-accent-strong"
                  href={`loadlab://pair?server=${encodeURIComponent(server.publicUrl)}&code=${server.code}`}
                >
                  <Laptop className="size-4" /> {t('Open in the LoadLab app')}
                </a>
              </div>
            </li>
            <li>{t('Otherwise enter this address and code in the app:')}</li>
          </ol>
          <CopyField text={server.publicUrl} label={t('Copy the address')} />
          <CopyField text={server.code!} label={t('Copy the code')} />
        </>
      ) : (
        <>
          <Field label={t('Hosts it may test')} hint={t('Comma-separated. The test server refuses everything else, whatever LoadLab asks for. * allows every public address.')}>
            <Input className="font-mono text-xs" value={allowed} onChange={(e) => setHosts(e.target.value)} />
          </Field>
          <div>
            <Tabs
              value={form}
              onChange={setForm}
              tabs={[
                { value: 'run', label: 'docker run' },
                { value: 'compose', label: 'Docker Compose' },
              ]}
            />
            <CopyField text={form === 'run' ? serverCommand(server, allowed) : composeFile(server, allowed)} label={t('Copy')} />
          </div>
          <p className="text-xs text-ink-3">{t('Run it on the other server. It needs Docker and only connects out to this address; no port has to be opened.')}</p>
        </>
      )}
      <p className="flex items-center gap-2 text-xs text-ink-3">
        <span className="size-2 animate-pulse rounded-full bg-accent" />
        {minutes > 0 ? t('Waiting for the connection… The code works once and for {n} more minutes.', { n: minutes }) : t('The code has expired. Close this window and create a new one.')}
      </p>
    </div>
  );
}

const EMPTY = { name: '', kind: 'computer' as TestServer['kind'], location: '', labels: '' };
const toLabels = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

function DetailFields({ value, onChange }: { value: typeof EMPTY; onChange: (v: typeof EMPTY) => void }) {
  return (
    <>
      <Field label={t('Name')}>
        <Input value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} placeholder={value.kind === 'computer' ? t('Office Mac') : t('Server in Frankfurt')} autoFocus />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('Location (optional)')} hint={t('Results show it, because distance changes response times.')}>
          <Input value={value.location} onChange={(e) => onChange({ ...value, location: e.target.value })} placeholder="Istanbul" />
        </Field>
        <Field label={t('Labels (optional)')} hint={t('Comma-separated. A plan can ask for any free test server with a label.')}>
          <Input value={value.labels} onChange={(e) => onChange({ ...value, labels: e.target.value })} placeholder="eu, fast" />
        </Field>
      </div>
    </>
  );
}

function KindButton({ active, icon, title, text, onClick }: { active: boolean; icon: React.ReactNode; title: string; text: string; onClick: () => void }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick} className={cx('rounded-md border p-3 text-left transition-colors', active ? 'border-accent bg-accent/10' : 'border-line-strong hover:bg-surface-2')}>
      <span className="flex items-center gap-2 text-sm font-medium text-ink">
        {icon} {title}
      </span>
      <span className="mt-1 block text-xs text-ink-3">{text}</span>
    </button>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-ink-3">{label}</dt>
      <dd className="tabular truncate text-sm text-ink">{children}</dd>
    </div>
  );
}

function Load({ pct }: { pct: number | null }) {
  if (pct === null) return <>—</>;
  return (
    <span className="flex items-center gap-2">
      {fmtPct(pct / 100, 0)}
      <span className="h-1.5 w-14 overflow-hidden rounded-full bg-surface-3">
        <span className={cx('block h-full rounded-full', pct > 90 ? 'bg-bad' : pct > 75 ? 'bg-warn' : 'bg-accent')} style={{ width: `${Math.min(100, pct)}%` }} />
      </span>
    </span>
  );
}

function ServerCard({ s, onEdit, onPair, onRemove }: { s: TestServer; onEdit: () => void; onPair: () => void; onRemove: () => void }) {
  const Icon = s.kind === 'computer' ? Laptop : Server;
  return (
    <li className="rounded-lg border border-line bg-surface p-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-md bg-surface-3">
          <Icon className="size-5 text-ink-2" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate font-medium">{s.name}</h2>
            <TestServerStatus status={s.status} />
            {s.labels.map((l) => (
              <Badge key={l}>{l}</Badge>
            ))}
          </div>
          <div className="mt-0.5 text-xs text-ink-3">
            {[s.kind === 'computer' ? t('Computer') : t('Server'), s.location, s.platform, s.version && `LoadLab ${s.version}`].filter(Boolean).join(' · ')}
          </div>
        </div>
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" aria-label={t('Edit {name}', { name: s.name })} title={t('Edit')} onClick={onEdit}>
            <Pencil className="size-3.5" />
          </Button>
          <Button size="sm" variant={s.status === 'waiting' ? 'secondary' : 'ghost'} aria-label={t('New pairing code for {name}', { name: s.name })} title={t('New pairing code')} onClick={onPair}>
            <KeyRound className="size-3.5" /> {s.status === 'waiting' && t('Connect')}
          </Button>
          <Button size="sm" variant="ghost" aria-label={t('Remove {name}', { name: s.name })} title={t('Remove')} onClick={onRemove}>
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      </div>
      {s.status !== 'waiting' && (
        <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Fact label={t('CPU in use')}>
            <Load pct={s.cpuPct} />
          </Fact>
          <Fact label={t('Memory')}>{s.memUsed != null ? `${fmtBytes(s.memUsed)} / ${fmtBytes(s.memTotal)}` : fmtBytes(s.memTotal)}</Fact>
          <Fact label={t('CPU for tests')}>{s.cores != null ? t('{n} of {total} cores', { n: fmtNum(s.cores, 1), total: fmtNum(s.totalCores) }) : '—'}</Fact>
          <Fact label={t('Users at most')}>{fmtNum(s.maxVus)}</Fact>
          <Fact label={t('Delay to LoadLab')}>{fmtMs(s.latencyMs)}</Fact>
          <Fact label={t('Last seen')}>{s.online ? t('now') : fmtAgo(s.lastSeenAt)}</Fact>
        </dl>
      )}
      {s.status === 'outdated' && (
        <div className="mt-3">
          <Alert tone="warn">{s.kind === 'computer' ? t('Its app belongs to another LoadLab version, so it gets no tests. Install the app of this version.') : t('Its image belongs to another LoadLab version, so it gets no tests. Start it again with the image of this version.')}</Alert>
        </div>
      )}
      {s.run && (
        <p className="mt-3 text-sm">
          <Link to={`/runs/${s.run.id}`} className="text-accent hover:underline">
            {s.run.name} →
          </Link>
        </p>
      )}
      {s.status !== 'waiting' && (
        <p className="mt-3 text-xs break-words text-ink-3">
          {s.hosts.length ? t('Approved there: {hosts}', { hosts: s.hosts.map((h) => (h.host === '*' ? t('every public address') : h.private ? t('{host} (private network)', { host: h.host }) : h.host)).join(', ') }) : t('Its owner has not approved any host yet, so no test can run there.')}
        </p>
      )}
    </li>
  );
}

export default function TestServersPage() {
  const toast = useToast();
  const { data, loading, reload } = useLoad(() => api.get<TestServer[]>('/api/test-servers'), [], 4000);
  const system = useLoad(() => api.get('/api/system'), [], 10_000);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<TestServer | null>(null);
  const [connecting, setConnecting] = useState<NewTestServer | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (editing) setForm({ name: editing.name, kind: editing.kind, location: editing.location, labels: editing.labels.join(', ') });
  }, [editing]);

  if (loading && !data) return <Loading />;
  const workers = (system.data?.nodes ?? []).filter((n: any) => n.role === 'worker' && n.online);
  const close = () => {
    setAdding(false);
    setEditing(null);
    setConnecting(null);
    setError(null);
    void reload();
  };
  const submit = async () => {
    setError(null);
    const body = { name: form.name, location: form.location, labels: toLabels(form.labels) };
    try {
      if (editing) {
        await api.put(`/api/test-servers/${editing.id}`, body);
        close();
      } else setConnecting(await api.post<NewTestServer>('/api/test-servers', { ...body, kind: form.kind }));
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <>
      <PageHeader
        title={t('Test servers')}
        subtitle={t('Computers and servers that send the load. Plans, results and settings stay here.')}
        actions={
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => (setForm(EMPTY), setAdding(true))}>
            {t('Add test server')}
          </Button>
        }
      />
      <ul className="space-y-3">
        <li className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface p-4">
          <div className="grid size-9 shrink-0 place-items-center rounded-md bg-accent/15">
            <ServerCog className="size-5 text-tint-blue" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-medium">{t('LoadLab itself')}</h2>
            <p className="text-xs text-ink-3">{t('The workers next to this dashboard. Best for light and scheduled tests.')}</p>
          </div>
          <span className="w-full text-sm text-ink-2 sm:w-auto">{t('{free} of {n} workers free', { free: workers.filter((w: any) => !w.activeRun).length, n: workers.length })}</span>
        </li>
        {(data ?? []).map((s) => (
          <ServerCard
            key={s.id}
            s={s}
            onEdit={() => setEditing(s)}
            onPair={async () => {
              if (s.status !== 'waiting' && !confirm(t('Create a new pairing code? The current connection ends when the code is used.'))) return;
              try {
                setConnecting(await api.post<NewTestServer>(`/api/test-servers/${s.id}/pairing`));
              } catch (e) {
                toast(errorText(e), 'bad');
              }
            }}
            onRemove={async () => {
              if (!confirm(s.run ? t('Remove “{name}”? Its key stops working and the test that runs there ends.', { name: s.name }) : t('Remove “{name}”? Its key stops working.', { name: s.name }))) return;
              try {
                await api.del(`/api/test-servers/${s.id}`);
                toast(t('Test server removed'), 'good');
                void reload();
              } catch (e) {
                toast(errorText(e), 'bad');
              }
            }}
          />
        ))}
      </ul>
      {!data?.length && (
        <Card className="mt-3">
          <Empty icon={<Laptop className="size-8" />} title={t('No other machine yet')}>
            {t('Add your computer or another server for tests that need more power, or to test from another place.')}
          </Empty>
        </Card>
      )}

      <Modal
        open={adding || !!editing || !!connecting}
        onClose={close}
        wide={connecting?.kind === 'server'}
        title={connecting ? t('Connect “{name}”', { name: connecting.name }) : editing ? t('Edit test server') : t('Add test server')}
        footer={
          connecting ? undefined : (
            <Button variant="primary" onClick={submit} disabled={!form.name.trim()}>
              {editing ? t('Save') : t('Continue')}
            </Button>
          )
        }
      >
        {connecting ? (
          <ConnectSteps server={connecting} onDone={close} />
        ) : (
          <div className="space-y-3">
            {error && <Alert tone="bad">{error}</Alert>}
            {!editing && (
              <div className="grid gap-2 sm:grid-cols-2">
                <KindButton active={form.kind === 'computer'} icon={<Laptop className="size-4" />} title={t('A computer')} text={t('With the LoadLab app, for example your Mac')} onClick={() => setForm({ ...form, kind: 'computer' })} />
                <KindButton active={form.kind === 'server'} icon={<Server className="size-4" />} title={t('Another server')} text={t('With one Docker command')} onClick={() => setForm({ ...form, kind: 'server' })} />
              </div>
            )}
            <DetailFields value={form} onChange={setForm} />
          </div>
        )}
      </Modal>
    </>
  );
}
