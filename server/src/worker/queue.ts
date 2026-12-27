import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import type { db } from '../lib/db.js';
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
