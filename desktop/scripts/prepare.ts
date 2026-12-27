// Puts the two programs the app starts into src-tauri/binaries, under the names Tauri expects: the test server built
// from this repository, and the official k6 release, checked against the digests below.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// keep in step with K6_VERSION in the Dockerfile; digests: k6-v<version>-checksums.txt of the release
const K6_VERSION = '2.3.0';
const TARGETS: Record<string, { bun: string; k6: string; sha256: string }> = {
  'aarch64-apple-darwin': { bun: 'bun-darwin-arm64', k6: 'macos-arm64.zip', sha256: 'b2417a3038edc5fe81dc178a889237724b595c5c9cfed875822008e46e862c7d' },
  'x86_64-apple-darwin': { bun: 'bun-darwin-x64', k6: 'macos-amd64.zip', sha256: 'c83bb16f54f0676afa4ea235fd757f3892d307dbd1bd201450de83af31986654' },
  'x86_64-pc-windows-msvc': { bun: 'bun-windows-x64', k6: 'windows-amd64.zip', sha256: '112276d495e5741c968e2bc09ea6196099c1275bd6db9ee0875d173c7148ce43' },
  'x86_64-unknown-linux-gnu': { bun: 'bun-linux-x64', k6: 'linux-amd64.tar.gz', sha256: '39c3117b6af817592dcd0ce4242105c0a7af10948c2a425306f0be8f7a8a8ab1' },
  'aarch64-unknown-linux-gnu': { bun: 'bun-linux-arm64', k6: 'linux-arm64.tar.gz', sha256: '5ca3433e8201da72a284aaa241a1bb5fb47f4abb4e384d39410ddd8062f49b90' },
};

const root = path.join(import.meta.dir, '../..');
const run = (cmd: string[], cwd?: string) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: 'inherit', stderr: 'inherit' });
  if (r.exitCode) throw new Error(`${cmd.join(' ')} failed`);
};
const triple = process.env.TAURI_ENV_TARGET_TRIPLE ?? /host: (\S+)/.exec(Bun.spawnSync(['rustc', '-vV']).stdout.toString())![1];
const target = TARGETS[triple];
if (!target) throw new Error(`Unsupported target: ${triple}`);
if (!readFileSync(path.join(root, 'Dockerfile'), 'utf8').includes(`ARG K6_VERSION=${K6_VERSION}\n`)) throw new Error('The Dockerfile uses another k6 version; update K6_VERSION and the digests here');

const out = path.join(root, 'desktop/src-tauri/binaries');
const exe = triple.includes('windows') ? '.exe' : '';
mkdirSync(out, { recursive: true });

const k6 = path.join(out, `k6-${triple}${exe}`);
const marker = `${k6}.sha256`;
if (!existsSync(k6) || !existsSync(marker) || readFileSync(marker, 'utf8') !== target.sha256) {
  const name = `k6-v${K6_VERSION}-${target.k6}`;
  const res = await fetch(`https://github.com/grafana/k6/releases/download/v${K6_VERSION}/${name}`);
  if (!res.ok) throw new Error(`k6 download: ${res.status}`);
  const archive = Buffer.from(await res.arrayBuffer());
  const digest = createHash('sha256').update(archive).digest('hex');
  if (digest !== target.sha256) throw new Error(`${name} has the digest ${digest}, expected ${target.sha256}`);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loadlab-k6-'));
  try {
    writeFileSync(path.join(dir, name), archive);
    // bsdtar on macOS and Windows also reads zip files
    run(['tar', '-xf', name], dir);
    copyFileSync(path.join(dir, name.replace(/\.(zip|tar\.gz)$/, ''), `k6${exe}`), k6);
    chmodSync(k6, 0o755);
    writeFileSync(marker, target.sha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`Checked and unpacked k6 ${K6_VERSION}`);
}

if (!existsSync(path.join(root, 'server/node_modules'))) run(['bun', 'install', '--frozen-lockfile'], path.join(root, 'server'));
run(['bun', 'scripts/build-agent.ts', target.bun, path.join(out, `loadlab-agent-${triple}${exe}`)], path.join(root, 'server'));
