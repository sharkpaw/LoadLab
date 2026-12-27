import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_ENDPOINTS, ENDPOINTS, OPEN_ENDPOINTS } from '../src/lib/endpoints';
import { buildOpenApi } from '../src/lib/openapi';

const doc = buildOpenApi();
const operations: [string, any][] = Object.entries<Record<string, any>>(doc.paths).flatMap(([p, methods]) => Object.entries(methods).map(([m, op]): [string, any] => [`${m.toUpperCase()} ${p}`, op]));

test('docs/openapi.json is current (bun run openapi)', () => {
  expect(JSON.parse(readFileSync(path.join(import.meta.dir, '../../docs/openapi.json'), 'utf8'))).toEqual(doc);
});

test('every endpoint is described with its scope', () => {
  const routes = Object.keys({ ...ENDPOINTS, ...OPEN_ENDPOINTS, ...AGENT_ENDPOINTS }).map((r) => r.replace(/:(\w+)/g, '{$1}'));
  expect(operations.map(([r]) => r).sort()).toEqual(routes.sort());
  for (const [route, op] of operations) expect([route, op['x-scope']]).toEqual([route, ENDPOINTS[route.replace(/\{(\w+)\}/g, ':$1')]?.scope]);
  expect(new Set(operations.map(([, op]) => op.operationId)).size).toBe(operations.length);
});

test('all references lead somewhere', () => {
  const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]);
  expect(refs.length).toBeGreaterThan(50);
  for (const ref of new Set(refs)) {
    const target = ref.slice(2).split('/').reduce((o: any, k) => o?.[k], doc);
    expect([ref, typeof target]).toEqual([ref, 'object']);
  }
});

test('request bodies come from the schemas that are enforced', () => {
  const start = doc.paths['/api/plans/{id}/start'].post;
  expect(start.parameters.map((p: any) => p.name)).toEqual(['id', 'Idempotency-Key']);
  expect(start.requestBody.required).toBe(false);
  expect(doc.paths['/api/sites'].post.requestBody).toMatchObject({ required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/SiteInput' } } } });
  expect(doc.components.schemas.SiteInput.required).toEqual(['name', 'baseUrl']);
  expect(doc.paths['/api/health'].get.security).toEqual([]);
  expect(doc.paths['/api/agent/pair'].post.security).toEqual([]);
  expect(doc.paths['/api/agent/poll'].post.security).toEqual([{ testServerKey: [] }]);
});

test('LoadLab, the dashboard and the desktop app carry the same version', async () => {
  const root = new URL('../../', import.meta.url);
  const read = (file: string) => Bun.file(new URL(file, root)).text();
  const { version } = JSON.parse(await read('server/package.json'));
  for (const file of ['web/package.json', 'desktop/src-tauri/tauri.conf.json']) expect([file, JSON.parse(await read(file)).version]).toEqual([file, version]);
  expect(await read('desktop/src-tauri/Cargo.toml')).toContain(`\nversion = "${version}"\n`);
});
