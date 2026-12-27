// Upgrades a filled database from the last version without managed installs (migration 0005).
//   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bun run test
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

const server = process.env.TEST_DATABASE_URL;
const migrations = path.join(import.meta.dir, '../../migrations');
const OLD = 5;

describe.skipIf(!server)('upgrade of a filled database', () => {
  const name = `loadlab_migration_${Date.now()}`;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loadlab-migrations-'));
  let admin: pg.Client;
  let db: pg.Pool;
  const rows = async (q: string) => (await db.query(q)).rows;

  beforeAll(async () => {
    admin = new pg.Client(server);
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(server!);
    url.pathname = `/${name}`;
    db = new pg.Pool({ connectionString: url.toString() });

    cpSync(migrations, dir, { recursive: true });
    const journal = path.join(dir, 'meta/_journal.json');
    const all = JSON.parse(readFileSync(journal, 'utf8'));
    writeFileSync(journal, JSON.stringify({ ...all, entries: all.entries.filter((e: { idx: number }) => e.idx <= OLD) }));
    await migrate(drizzle(db), { migrationsFolder: dir });

    await db.query(`
      INSERT INTO "user" (id, name, email) VALUES ('u1', 'Ada', 'ada@example.com');
      INSERT INTO api_tokens (name, token_hash, prefix) VALUES ('CI', 'hash-1', 'll_abcd'), ('Agent', 'hash-2', 'll_efgh');
      INSERT INTO sites (id, name, base_url, variables) VALUES ('11111111-1111-4111-8111-111111111111', 'Shop', 'https://shop.example.com', '{"a":"b"}');
      INSERT INTO workflows (id, site_id, name, definition) VALUES ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', 'Browse', '{"steps":[]}');
      INSERT INTO test_plans (id, site_id, name, config, schedule) VALUES ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111', 'Nightly', '{"flows":[]}', '0 3 * * *');
      INSERT INTO runs (id, plan_id, site_id, name, kind, status, config, summary, finished_at)
        SELECT gen_random_uuid(), '33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111', 'Run ' || i, 'soak', 'completed', '{"meta":{}}', '{"requests":5}', now()
          FROM generate_series(1, 500) i;
      INSERT INTO run_metrics (run_id, t, ts) SELECT id, t, now() FROM runs, generate_series(1, 20) t;`);
    await migrate(drizzle(db), { migrationsFolder: migrations });
    // starting a second time changes nothing
    await migrate(drizzle(db), { migrationsFolder: migrations });
  });
  afterAll(async () => {
    await db?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  test('keeps every record', async () => {
    const [n] = await rows(`SELECT (SELECT count(*)::int FROM runs) AS runs, (SELECT count(*)::int FROM run_metrics) AS metrics, (SELECT count(*)::int FROM test_plans) AS plans, (SELECT count(*)::int FROM "user") AS users`);
    expect(n).toEqual({ runs: 500, metrics: 10_000, plans: 1, users: 1 });
  });

  test('existing keys keep full access, new ones have to name a scope', async () => {
    expect(await rows('SELECT name, scope, site_ids, expires_at FROM api_tokens ORDER BY name')).toEqual([
      { name: 'Agent', scope: 'admin', site_ids: null, expires_at: null },
      { name: 'CI', scope: 'admin', site_ids: null, expires_at: null },
    ]);
    expect(db.query(`INSERT INTO api_tokens (name, token_hash, prefix) VALUES ('x', 'h', 'p')`)).rejects.toThrow('scope');
    expect(db.query(`INSERT INTO api_tokens (name, token_hash, prefix, scope) VALUES ('x', 'h', 'p', 'root')`)).rejects.toThrow('api_tokens_scope_check');
  });

  test('old runs do not trigger webhooks, new ones do', async () => {
    expect(await rows('SELECT notified, count(*)::int AS n FROM runs GROUP BY 1')).toEqual([{ notified: 2, n: 500 }]);
    const [r] = await rows(`INSERT INTO runs (site_id, name, kind, config) SELECT site_id, 'New', 'soak', '{}' FROM runs LIMIT 1 RETURNING notified`);
    expect(r.notified).toBe(0);
  });

  test('existing sites have no safety limits until somebody sets them', async () => {
    expect(await rows('SELECT production, safety, variables FROM sites')).toEqual([{ production: false, safety: {}, variables: { a: 'b' } }]);
  });
});
