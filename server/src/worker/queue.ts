import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import type { db } from '../lib/db.js';
import { keys, redis } from '../lib/redis.js';
import type { JobRecord } from '../lib/test-servers.js';
import { runs } from '../db/schema.js';

/**
 * Takes the oldest queued run, exactly one. The subquery is compared with `=`, not `IN`: PostgreSQL may run an `IN`
 * subquery once per row, and with SKIP LOCKED each time returns another run, so one worker took several and left all
 * but one in "starting" forever. An uncorrelated scalar subquery runs once.
 */
export function claimNext(on: Pick<typeof db, 'select' | 'update'>, workerId: string, fits?: SQL) {
  const next = on
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.status, 'queued'), fits))
    .orderBy(asc(runs.createdAt))
    .limit(1)
    .for('update', { skipLocked: true });
  return on
    .update(runs)
    .set({ status: 'starting', workerId })
    .where(and(eq(runs.id, sql`(${next})`), eq(runs.status, 'queued')));
}

/**
 * Reserves test servers for a run, all of them or none: the first of them gets shard `from`. The reservation ends by
 * itself when the lead worker disappears, because only that one keeps it alive.
 */
export async function reserveTestServers(ids: string[], runId: string, from: number): Promise<boolean> {
  for (const [i, id] of ids.entries()) {
    const job: JobRecord = { runId, shard: from + i };
    if ((await redis.set(keys.testServerJob(id), JSON.stringify(job), 'EX', 90, 'NX')) === 'OK') continue;
    for (const taken of ids.slice(0, i)) await releaseTestServer(taken, runId);
    return false;
  }
  return true;
}

/** Ends the reservation, unless the test server already works for another run. */
export async function releaseTestServer(id: string, runId: string) {
  const raw = await redis.get(keys.testServerJob(id));
  if (raw && (JSON.parse(raw) as JobRecord).runId === runId) await redis.del(keys.testServerJob(id));
}
