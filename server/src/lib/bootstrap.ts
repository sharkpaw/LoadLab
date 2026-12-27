import { eq } from 'drizzle-orm';
import { authEnv, setupAuth } from './auth.js';
import { db, pool } from './db.js';
import { hashToken, tokenPrefix } from './services.js';
import { apiTokens, settings } from '../db/schema.js';

const SETTING = 'bootstrapApiKey';

/**
 * Creates the first API key from BOOTSTRAP_API_KEY(_FILE). The hash of the value is remembered, so a restart with the
 * same file does nothing, even if the key was replaced or revoked in the meantime. A new value in the file replaces
 * the secret of that key (or creates it again), and the old secret stops working.
 */
async function setupApiKey() {
  const secret = authEnv.BOOTSTRAP_API_KEY;
  if (!secret) return;
  const tokenHash = hashToken(secret);
  const [row] = await db.select().from(settings).where(eq(settings.key, SETTING));
  const applied = row?.value as { id: string; hash: string } | undefined;
  if (applied?.hash === tokenHash) return;

  const values = { tokenHash, prefix: tokenPrefix(secret), scope: authEnv.BOOTSTRAP_API_KEY_SCOPE, previousHash: null, previousExpiresAt: null };
  await db.transaction(async (tx) => {
    let [key] = applied ? await tx.update(apiTokens).set(values).where(eq(apiTokens.id, applied.id)).returning({ id: apiTokens.id }) : [];
    const created = !key;
    if (!key) [key] = await tx.insert(apiTokens).values({ ...values, name: 'Bootstrap' }).returning({ id: apiTokens.id });
    const value = { id: key.id, hash: tokenHash };
    await tx.insert(settings).values({ key: SETTING, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    console.log(`[bootstrap] API key ${created ? 'created' : 'replaced'} (scope ${values.scope})`);
  });
}

/** First admin and first API key. The lock keeps several API replicas from creating them twice. */
export async function bootstrap() {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(777002)');
    await setupAuth();
    await setupApiKey();
  } finally {
    await client.query('SELECT pg_advisory_unlock(777002)').catch(() => {});
    client.release();
  }
}
