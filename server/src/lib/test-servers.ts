import { readFileSync } from 'node:fs';
import path from 'node:path';
import { asc } from 'drizzle-orm';
import { PROTOCOL, scriptsHash, type Report } from '../agent/protocol.js';
import { testServers } from '../db/schema.js';
import type { RunnerConfig } from './compiler.js';
import { config } from './config.js';
import { db } from './db.js';
import { unapproved } from './hosts.js';
import { keys, redis } from './redis.js';
import type { RunOn } from './schemas.js';

// Which test servers there are and which of them can take a run. The API asks before a run is queued, the workers when
// they take it. Connecting them is the job of lib/gateway.ts.

export type TestServerRow = typeof testServers.$inferSelect;

/** What a test server is doing for a run. */
export interface JobRecord {
  runId: string;
  shard: number;
}

export interface TestServerState extends TestServerRow {
  online: boolean;
  /** Last report; of an offline one the last that was stored */
  report: Partial<Report>;
  job: JobRecord | null;
}

let scripts: string | undefined;
/** The k6 scripts of this LoadLab */
export const ownScripts = () => (scripts ??= scriptsHash(readFileSync(config.runnerPath, 'utf8'), readFileSync(path.join(path.dirname(config.runnerPath), 'safety.js'), 'utf8')));

export async function testServerStates(): Promise<TestServerState[]> {
  const rows = await db.select().from(testServers).orderBy(asc(testServers.name));
  if (!rows.length) return [];
  const [reports, jobs] = await Promise.all([redis.mget(rows.map((r) => keys.testServer(r.id))), redis.mget(rows.map((r) => keys.testServerJob(r.id)))]);
  return rows.map((r, i) => ({
    ...r,
    online: !!r.keyHash && reports[i] !== null,
    report: reports[i] ? JSON.parse(reports[i]!) : r.info,
    job: jobs[i] ? JSON.parse(jobs[i]!) : null,
  }));
}

export const isOutdated = (s: TestServerState) => s.online && (s.report.protocol !== PROTOCOL || s.report.scripts !== ownScripts());

/** Why this test server cannot run its share of a test at all, or null. That it is busy right now is no reason. */
export function unfit(s: TestServerState, runner: Pick<RunnerConfig, 'allowedHosts' | 'meta'>): string | null {
  const name = `Test server "${s.name}"`;
  if (!s.keyHash) return `${name} has not been connected yet`;
  if (!s.online) return `${name} is offline`;
  if (isOutdated(s)) return `${name} runs another LoadLab version (${s.report.version}); update it`;
  if (s.report.paused) return `${name} is paused by its owner`;
  const share = Math.ceil(runner.meta.peakVus / runner.meta.shards);
  if (share > (s.report.maxVus ?? 0)) return `${name} can generate at most ${s.report.maxVus} users; its share of this test is ${share}`;
  const missing = unapproved(runner.allowedHosts, s.report.hosts ?? []);
  if (missing.length) return `${name} has not approved these hosts: ${missing.join(', ')}. Its owner can allow them there`;
  return null;
}

type Wanted = Pick<RunOn, 'label'> & { ids: string[]; count: number };

/**
 * The test servers for a run: the chosen ones, or enough free ones with the label. `reasons` says what is in the way;
 * it is empty if it only takes waiting.
 */
export function pick(states: TestServerState[], want: Wanted, runner: Pick<RunnerConfig, 'allowedHosts' | 'meta'>): { servers: TestServerState[] | null; reasons: string[] } {
  if (!want.label) {
    const chosen = want.ids.map((id) => states.find((s) => s.id === id));
    if (chosen.some((s) => !s)) return { servers: null, reasons: ['A chosen test server no longer exists; edit the plan'] };
    const servers = chosen as TestServerState[];
    const reasons = servers.map((s) => unfit(s, runner)).filter((r): r is string => !!r);
    return { servers: reasons.length || servers.some((s) => s.job) ? null : servers, reasons };
  }
  const labeled = states.filter((s) => s.labels.includes(want.label!));
  const fit = labeled.filter((s) => !unfit(s, runner));
  if (fit.length < want.count) {
    const why = labeled.map((s) => unfit(s, runner)).filter((r): r is string => !!r);
    return { servers: null, reasons: [`This test needs ${want.count} test servers with the label "${want.label}", but only ${fit.length} can take it`, ...why] };
  }
  const free = fit.filter((s) => !s.job);
  return { servers: free.length >= want.count ? free.slice(0, want.count) : null, reasons: [] };
}

/** Remembers hosts that a test asked for, so the owner sees them on the machine and can approve them there. */
export async function rememberWanted(states: TestServerState[], hosts: string[], siteName: string) {
  for (const s of states) {
    const missing = unapproved(hosts, s.report.hosts ?? []).slice(0, 50);
    if (!missing.length) continue;
    await redis.hset(keys.testServerWanted(s.id), Object.fromEntries(missing.map((h) => [h, siteName.slice(0, 120)])));
    await redis.expire(keys.testServerWanted(s.id), 7 * 86400);
    await redis.publish(keys.testServerWake, s.id);
  }
}
