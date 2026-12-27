// A test server: connects to a LoadLab elsewhere and runs its tests here (docs/test-servers.md).
//   container:   bun src/agent.ts            settings from environment variables
//   desktop app: loadlab-agent --stdio       settings and commands as JSON lines on stdin, status on stdout
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { z } from 'zod';
import { Agent } from './agent/agent.js';
import { env } from './agent/config.js';
import { parseHosts } from './agent/guard.js';
import { Link, serverUrl } from './agent/link.js';
import { ApprovedHostSchema, OWNER_STOPPED, parseKey } from './agent/protocol.js';
import { availableCores } from './lib/proc.js';

const fail = (message: string): never => {
  console.error(`[test-server] ${message}`);
  process.exit(1);
};
const log = (line: string) => console.log(`[test-server] ${line}`);

/** Leftovers of a run that was cut off */
function emptyWorkDir() {
  rmSync(env.WORK_DIR, { recursive: true, force: true });
  mkdirSync(env.WORK_DIR, { recursive: true, mode: 0o700 });
}

async function container() {
  const stored = path.join(env.DATA_DIR, 'key.json');
  const read = (): { key: string; code: string } | null => {
    try {
      return JSON.parse(readFileSync(stored, 'utf8'));
    } catch {
      return null;
    }
  };
  if (!env.LOADLAB_URL) return fail('LOADLAB_URL is required: the address of your LoadLab');
  const server = serverUrl(env.LOADLAB_URL, env.LOADLAB_ALLOW_HTTP);
  const hosts = [...parseHosts(env.ALLOWED_HOSTS, false), ...parseHosts(env.PRIVATE_HOSTS, true)];
  if (!hosts.length) log('ALLOWED_HOSTS is empty, so no test can run here yet');
  emptyWorkDir();
  const agent = new Agent({ paused: false, cores: env.MAX_CPU ?? availableCores(), maxVus: env.MAX_USERS ?? null, hosts }, { k6Bin: env.K6_BIN, workDir: env.WORK_DIR, log, onContact: () => writeFileSync(path.join(env.WORK_DIR, 'alive'), '') });

  let key = env.LOADLAB_KEY;
  if (!key) {
    const known = read();
    const code = env.LOADLAB_PAIRING_CODE;
    // a new code means that the old key is no longer wanted
    if (known && (!code || known.code === code)) key = known.key;
    else if (!code) return fail('Set LOADLAB_PAIRING_CODE (from "Add test server" in LoadLab) or LOADLAB_KEY_FILE');
    else {
      const paired = await Link.pair(server, code, agent.report()).catch((e) => fail(`Could not connect: ${e.message}`));
      key = paired.key;
      try {
        mkdirSync(env.DATA_DIR, { recursive: true });
        writeFileSync(stored, JSON.stringify({ key, code }), { mode: 0o600 });
        chmodSync(stored, 0o600);
      } catch (e) {
        log(`The key cannot be saved in ${env.DATA_DIR} (${(e as Error).message}). After a restart this test server needs a new pairing code`);
      }
      log(`Connected to ${server} as "${paired.name}"`);
    }
  }
  if (!parseKey(key)) return fail('LOADLAB_KEY is not a test server key (lla_…)');
  agent.connect(server, key);

  const shutdown = async () => {
    log('shutting down…');
    await Promise.race([agent.stopJob('The test server was shut down'), new Promise((r) => setTimeout(r, 50_000))]);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

const CommandSchema = z.discriminatedUnion('do', [
  z.object({ do: z.literal('settings'), paused: z.boolean(), cores: z.number().min(1), maxVus: z.number().int().min(1).nullable(), hosts: z.array(ApprovedHostSchema) }),
  z.object({ do: z.literal('pair'), server: z.string(), code: z.string() }),
  z.object({ do: z.literal('connect'), server: z.string(), key: z.string() }),
  z.object({ do: z.literal('disconnect') }),
  z.object({ do: z.literal('stop') }),
]);

/** For the desktop app. The key comes over stdin, so it is in no argument, environment or file. */
async function stdio() {
  const say = (o: object) => process.stdout.write(JSON.stringify(o) + '\n');
  emptyWorkDir();
  // nothing is accepted before the app has sent the owner's settings
  const agent = new Agent({ paused: true, cores: 1, maxVus: null, hosts: [] }, { k6Bin: env.K6_BIN, workDir: env.WORK_DIR, log: (line) => say({ log: line }) });
  const status = () => say({ status: agent.status() });
  setInterval(status, 1000);
  for await (const line of readline.createInterface({ input: process.stdin })) {
    try {
      const c = CommandSchema.parse(JSON.parse(line));
      if (c.do === 'settings') agent.update({ paused: c.paused, cores: c.cores, maxVus: c.maxVus, hosts: c.hosts });
      else if (c.do === 'connect') agent.connect(serverUrl(c.server), c.key);
      else if (c.do === 'disconnect') agent.disconnect();
      else if (c.do === 'stop') void agent.stopJob(OWNER_STOPPED);
      else {
        const server = serverUrl(c.server);
        const { key, name } = await Link.pair(server, c.code, agent.report());
        say({ paired: { server, key, name } });
        agent.connect(server, key);
      }
      status();
    } catch (e) {
      say({ error: e instanceof z.ZodError ? 'Invalid command' : (e as Error).message });
    }
  }
  // the app is gone
  await Promise.race([agent.stopJob('LoadLab was closed on the computer that ran it'), new Promise((r) => setTimeout(r, 10_000))]);
  process.exit(0);
}

await (process.argv.includes('--stdio') ? stdio() : container());
