import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withPassword, withSecretFiles } from '../src/lib/config';

const dir = mkdtempSync(path.join(os.tmpdir(), 'loadlab-secrets-'));
afterAll(() => rmSync(dir, { recursive: true }));
const file = (name: string, text: string) => {
  writeFileSync(path.join(dir, name), text);
  return path.join(dir, name);
};

test('NAME_FILE sets NAME without the final line break and leaves the source alone', () => {
  const source = { API_FILE: file('a', 'se cret\n'), OTHER: 'x' };
  expect(withSecretFiles(source, ['API', 'UNSET'])).toEqual({ ...source, API: 'se cret' });
  expect(source).not.toHaveProperty('API');
});

test('a password with special characters survives the connection string', () => {
  const url = withPassword('postgres://app@db:5432/app', 'a%2F@:/#?b');
  expect(decodeURIComponent(new URL(url).password)).toBe('a%2F@:/#?b');
  expect(new URL(url).host).toBe('db:5432');
  expect(withPassword('postgres://app:old@db/app', undefined)).toBe('postgres://app:old@db/app');
});

test('unusable secret files stop the start and name the variable, not the secret', () => {
  const start = (env: Record<string, string>) => {
    const r = Bun.spawnSync(['bun', path.join(import.meta.dir, '../src/lib/config.ts')], { env: { PATH: process.env.PATH!, DATABASE_URL: 'postgres://a@b/c', ...env }, stderr: 'pipe' });
    return [r.exitCode, r.stderr.toString()] as const;
  };
  expect(start({ DATABASE_PASSWORD_FILE: file('ok', 'x') })[0]).toBe(0);
  for (const env of [{ MCP_TOKEN_FILE: path.join(dir, 'missing') }, { MCP_TOKEN_FILE: file('empty', '\n') }, { MCP_TOKEN: 'plain-secret-value-1', MCP_TOKEN_FILE: file('both', 'file-secret-value-2') }]) {
    const [code, output] = start(env);
    expect(code).toBe(1);
    expect(output).toContain('MCP_TOKEN_FILE');
    expect(output).not.toMatch(/secret-value/);
  }
});
