// Installs LoadLab the way a control panel would, with docker-compose.managed.yml: no terminal, secrets from files,
// read-only containers without root. Starts and removes its own stack.
//   LOADLAB_IMAGE=loadlab:test bun test/e2e/install.ts
import crypto from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = process.env.INSTALL_PORT ?? '8098';
const root = path.join(import.meta.dir, '../../..');
// Docker Desktop and similar VMs only share the home directory
const dir = mkdtempSync(path.join(process.env.INSTALL_DIR ?? os.homedir(), '.loadlab-install-test-'));
// two installs at the same time need their own INSTALL_PROJECT and INSTALL_PORT
const project = process.env.INSTALL_PROJECT ?? 'loadlab-install-test';
const secrets: Record<string, string> = {};
const put = (name: string, value: string) => {
  secrets[name] = value;
  writeFileSync(path.join(dir, name), value + '\n');
  // readable inside the containers, which run as different users; the directory itself is private
  chmodSync(path.join(dir, name), 0o444);
};
const random = (n: number) => crypto.randomBytes(n).toString('base64url');
const rewrite = (name: string, value: string) => {
  chmodSync(path.join(dir, name), 0o644);
  put(name, value);
};
put('postgres_password', random(24));
put('auth_secret', crypto.randomBytes(32).toString('hex'));
put('admin_password', random(16));
put('api_key', `ll_${random(32)}`);
writeFileSync(path.join(dir, 'target.yml'), `services: {target: {image: "oven/bun:1.4.3-alpine", user: bun, command: [bun, /t.ts], volumes: ["${root}/server/test/e2e/target.ts:/t.ts:ro"], networks: [edge]}}\n`);

const env = { ...process.env, SECRETS_DIR: dir, PORT, PUBLIC_URL: `http://localhost:${PORT}`, WORKER_REPLICAS: '2' };
function docker(...args: string[]) {
  const r = Bun.spawnSync(['docker', ...args], { env, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode) throw new Error(`docker ${args.join(' ')}\n${r.stderr}`);
  return r.stdout.toString();
}
const compose = (...args: string[]) => docker('compose', '-p', project, '-f', path.join(root, 'docker-compose.managed.yml'), '-f', path.join(dir, 'target.yml'), ...args);
const up = (...args: string[]) => compose('up', '-d', '--wait', '--wait-timeout', '180', ...args);

process.env.BASE_URL = env.PUBLIC_URL;
process.env.ADMIN_PASSWORD = secrets.admin_password;
const { asKey, assert, call } = await import('./client');
const step = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  console.log(`✓ ${name}`);
};
const status = async (key: string, url = '/api/me') => (await asKey(key, 'GET', url)).status;

let failed = false;
try {
  await step('installs and gets ready without anybody signing in', () => void up());

  await step('the key and the admin from the files work', async () => {
    const me = await asKey(secrets.api_key, 'GET', '/api/me');
    assert(me.status === 200 && me.data.access.scope === 'admin', `key: ${me.status}`);
    assert((await call('POST', '/api/auth/sign-in/email', { email: 'admin@example.com', password: secrets.admin_password })).status === 200, 'admin sign-in');
  });

  await step('containers are locked down and do not show the secrets', () => {
    const ids = compose('ps', '-q').trim().split('\n');
    const all = JSON.parse(docker('inspect', ...ids)).filter((c: any) => !c.Name.includes('target'));
    assert(all.length === 5, `${all.length} containers`);
    for (const c of all) {
      assert(c.HostConfig.ReadonlyRootfs && c.HostConfig.CapDrop?.includes('ALL') && !c.HostConfig.CapAdd?.length, `${c.Name}: read-only, no capabilities`);
      assert(c.HostConfig.SecurityOpt?.some((o: string) => o.startsWith('no-new-privileges')), `${c.Name}: no-new-privileges`);
      const status = docker('exec', c.Id, 'cat', '/proc/1/status');
      assert(!/^Uid:\s+0\b/m.test(status) && /^CapEff:\s+0+$/m.test(status) && /^NoNewPrivs:\s+1$/m.test(status), `${c.Name}: ${status}`);
      for (const [name, value] of Object.entries(secrets)) assert(!JSON.stringify(c).includes(value), `${c.Name} shows ${name}`);
    }
    const logs = compose('logs', '--no-color');
    for (const [name, value] of Object.entries(secrets)) assert(!logs.includes(value), `${name} in the logs`);
  });

  await step('a test split across both workers runs in them', async () => {
    const post = async (url: string, body: unknown) => {
      const r = await asKey(secrets.api_key, 'POST', url, body);
      assert(r.status === 200, `${url}: ${r.status} ${JSON.stringify(r.data)}`);
      return r.data;
    };
    const site = await post('/api/sites', { name: 'Target', baseUrl: 'http://target:8080' });
    const wf = await post('/api/workflows', { siteId: site.id, name: 'Read', status: 'active', definition: { steps: [{ type: 'request', name: 'Open', url: '/record' }] } });
    const plan = await post('/api/plans', { siteId: site.id, name: 'Plan', config: { flows: [{ workflowId: wf.id }], profile: { kind: 'constant_vus', vus: 2, duration: 5 }, options: { workers: 2 } } });
    const { id } = await post(`/api/plans/${plan.id}/start`, {});
    for (let i = 0; i < 90; i++) {
      const run = (await asKey(secrets.api_key, 'GET', `/api/runs/${id}`)).data;
      if (run.finishedAt) {
        assert(run.status === 'completed' && run.summary.requests > 0, `${run.status}: ${run.error}`);
        return;
      }
      await Bun.sleep(1000);
    }
    throw new Error('the run did not finish');
  });

  const keys = async (key: string) => (await asKey(key, 'GET', '/api/tokens')).data as any[];
  await step('restarting creates nothing twice', async () => {
    up('--force-recreate', 'loadlab');
    assert((await keys(secrets.api_key)).length === 1, 'one key');
    assert((await asKey(secrets.api_key, 'GET', '/api/users')).data.length === 1, 'one user');
  });

  const old = secrets.api_key;
  await step('a new value in the file replaces the key', async () => {
    const [before] = await keys(old);
    rewrite('api_key', `ll_${random(32)}`);
    up('--force-recreate', 'loadlab');
    assert((await status(old)) === 401, 'old secret');
    const after = await keys(secrets.api_key);
    assert(after.length === 1 && after[0].id === before.id, 'same key');
  });

  await step('a restart does not bring back a secret that was replaced or revoked over the API', async () => {
    const [{ id }] = await keys(secrets.api_key);
    const rotated = (await asKey(secrets.api_key, 'POST', `/api/tokens/${id}/rotate`)).data.token;
    up('--force-recreate', 'loadlab');
    assert((await status(secrets.api_key)) === 401 && (await status(rotated)) === 200, 'rotated secret');
    await asKey(rotated, 'DELETE', `/api/tokens/${id}`);
    up('--force-recreate', 'loadlab');
    assert((await status(secrets.api_key)) === 401 && (await status(rotated)) === 401, 'revoked key');
  });

  await step('health stays up and readiness goes down while Redis is away', async () => {
    const get = async (url: string) => {
      const r = await fetch(env.PUBLIC_URL + url);
      return [r.status, await r.json()] as const;
    };
    assert((await get('/api/ready'))[0] === 200, 'ready');
    compose('stop', 'redis');
    const [code, body] = await get('/api/ready');
    assert(code === 503 && body.redis === false && body.postgres === true, `ready: ${code} ${JSON.stringify(body)}`);
    assert((await get('/api/health'))[0] === 200, 'health');
    compose('start', 'redis');
    for (let i = 0; i < 30 && (await get('/api/ready'))[0] !== 200; i++) await Bun.sleep(1000);
    assert((await get('/api/ready'))[0] === 200, 'ready again');
  });
} catch (err) {
  failed = true;
  console.error(`✗ ${(err as Error).message}`);
  console.error(compose('logs', '--no-color', '--tail', '60'));
} finally {
  compose('down', '-v', '--remove-orphans');
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
