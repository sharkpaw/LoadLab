// The run queue against a real database.
//   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bun run test
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/db/schema.js';
import { claimNext } from '../../src/worker/queue.js';

const server = process.env.TEST_DATABASE_URL;

describe.skipIf(!server)('claiming runs', () => {
  const name = `loadlab_queue_${Date.now()}`;
  let admin: pg.Client;
  let pool: pg.Pool;
  const on = () => drizzle(pool, { schema, casing: 'snake_case' });
  const claim = (worker: string) => claimNext(on(), worker).returning({ name: schema.runs.name });

  beforeAll(async () => {
    admin = new pg.Client(server);
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(server!);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    await migrate(drizzle(pool), { migrationsFolder: path.join(import.meta.dir, '../../migrations') });
    await pool.query(`INSERT INTO sites (id, name, base_url) VALUES ('11111111-1111-4111-8111-111111111111', 'Shop', 'https://shop.example.com')`);
  });
  beforeEach(async () => {
    await pool.query(`TRUNCATE runs CASCADE;
      INSERT INTO runs (site_id, name, kind, config, created_at)
        SELECT '11111111-1111-4111-8111-111111111111', 'Run ' || i, 'soak', '{}', now() + i * interval '1 second' FROM generate_series(1, 40) i;`);
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.end();
  });

  // The table as it is in use: a history of finished runs, and more queued runs than the statistics know of. Then the
  // planner expects one row and runs an IN subquery once per queued run, each time locking the next one.
  test('takes one run at a time, the oldest first', async () => {
    await pool.query(`TRUNCATE runs CASCADE;
      INSERT INTO runs (site_id, name, kind, status, config, created_at)
        SELECT '11111111-1111-4111-8111-111111111111', 'Old ' || i, 'soak', 'completed', '{}', now() - i * interval '1 hour' FROM generate_series(1, 2000) i;
      ANALYZE runs;
      INSERT INTO runs (site_id, name, kind, config, created_at)
        SELECT '11111111-1111-4111-8111-111111111111', 'Run ' || i, 'soak', '{}', now() + i * interval '1 second' FROM generate_series(1, 6) i;`);
    for (let i = 1; i <= 5; i++) expect(await claim('w1')).toEqual([{ name: `Run ${i}` }]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM runs WHERE status = 'starting'`)).rows).toEqual([{ n: 5 }]);
  });

  test('workers at the same moment never share a run', async () => {
    const taken = (await Promise.all(Array.from({ length: 10 }, (_, i) => claim(`w${i}`)))).flat().map((r) => r.name);
    expect(taken.length).toBe(10);
    expect(new Set(taken).size).toBe(10);
  });

  test('an empty queue gives nothing', async () => {
    await pool.query(`UPDATE runs SET status = 'completed'`);
    expect(await claim('w1')).toEqual([]);
  });
});
