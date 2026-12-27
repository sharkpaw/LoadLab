import { readFileSync } from 'node:fs';

// Read the API key from stdin so it is never part of the command line.
const [base, id, options = '{}'] = process.argv.slice(2);
try {
  const url = new URL(base);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
      url.username || url.password || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error();
  const key = readFileSync(0, 'utf8').trim();
  if (!key) throw new Error();
  const response = await fetch(new URL('/api/runs/' + id + '/gate', url), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(JSON.parse(options)),
  });
  if (!response.ok) {
    console.error('Regression gate HTTP ' + response.status);
    process.exit(2);
  }
  const result = await response.json() as { passed: boolean };
  if (typeof result.passed !== 'boolean') throw new Error();
  console.log(JSON.stringify(result));
  process.exitCode = result.passed ? 0 : 1;
} catch {
  console.error('Gate unavailable. Usage: bun src/gate.ts URL RUN_ID [JSON] < api-key-file');
  process.exitCode = 2;
}

export {};
