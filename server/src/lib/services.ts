import { evaluateGate, GateSchema } from './gate.js';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import { CronExpressionParser } from 'cron-parser';
import { and, asc, count, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { config } from './config.js';
import { db, pool } from './db.js';
import { keys, redis, signal } from './redis.js';
import { ACTIVE_RUN_STATUSES, LIVE_RUN_STATUSES, apiTokens, runMetrics, runs, settings, sites, testPlans, workflowVersions, workflows } from '../db/schema.js';
import {
  CompileError,
  compileRun,
  countRequests,
  checkStaticHosts,
  hostAllowed,
  inlineIncludes,
  parseWorkflowDefinition,
  siteHosts,
  compileTargets,
  type RunnerConfig,
  type SiteRow,
  type WorkflowRow,
} from './compiler.js';
import { formatZodError, RotateInputSchema, SiteInputSchema, TokenInputSchema, type PlanConfig, type SiteInput, type StartOptions } from './schemas.js';
import { effectiveSafety, minutesOpen, startRefusal, type EffectiveSafety } from './safety.js';
import { canUseSite, currentAccess, hasScope, SYSTEM, withAccess, type Access } from './access.js';
import { HttpError } from './errors.js';
import { comparisonWarnings, differentPlaces } from './origin.js';
import { pick, rememberWanted, testServerStates } from './test-servers.js';

export { HttpError };

function notFound(what: string): never {
  throw new HttpError(404, `${what} not found`);
}

function asUuid(id: string, what = 'record'): string {
  if (!/^[0-9a-f-]{36}$/i.test(id ?? '')) notFound(what);
  return id;
}

/** Records of a site outside the key's limit look the same as records that don't exist. */
function checkSite(siteId: string, what: string) {
  if (!canUseSite(siteId)) notFound(what);
}

/** Filter for lists; undefined when the caller may see every site. */
function ownSites(col: PgColumn): SQL | undefined {
  const { siteIds } = currentAccess();
  return siteIds ? inArray(col, siteIds) : undefined;
}

/** Shared workflows (no site) can be read and used by every key, but changing one affects every site. */
function checkWorkflowWrite(siteId: string | null | undefined) {
  if (siteId) checkSite(siteId, 'Site');
  else if (currentAccess().siteIds) throw new HttpError(403, 'This key is limited to specific sites and cannot change shared workflows');
}

export const PROFILE_LABELS: Record<string, string> = {
  smoke: 'Smoke test',
  constant_vus: 'Constant users',
  constant_rate: 'Constant rate',
  ramp: 'Ramp-up',
  stress: 'Stress',
  spike: 'Spike',
  soak: 'Soak',
  breakpoint: 'Breakpoint',
  debug: 'Debug run',
};

const now = () => new Date();
const olderThanDays = (col: typeof runs.finishedAt, days: number) => lt(col, sql`now() - make_interval(days => ${days})`);

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

/** Headers, variables and datasets often hold test accounts; keys below "manage" see their names only. */
function withoutSecrets<T extends Pick<SiteRow, 'headers' | 'variables' | 'datasets'>>(site: T): T {
  if (hasScope(currentAccess(), 'manage')) return site;
  const hide = (o: Record<string, string>) => Object.fromEntries(Object.keys(o).map((k) => [k, '***']));
  return { ...site, headers: hide(site.headers), variables: hide(site.variables), datasets: Object.fromEntries(Object.keys(site.datasets).map((k) => [k, []])) };
}

/** What the API shows of a site; `limits` are the safety limits in effect, defaults included. */
const publicSite = <T extends SiteRow>(site: T) => ({ ...withoutSecrets(site), limits: effectiveSafety(site) });

export async function listSites() {
  const rows = await db
    .select({
      ...getTableColumns(sites),
      workflowCount: db.$count(workflows, and(eq(workflows.siteId, sites.id), ne(workflows.status, 'archived'))),
      runCount: db.$count(runs, eq(runs.siteId, sites.id)),
      // drizzle doesn't qualify columns in single-table selects; the outer table is written explicitly in the correlated subquery
      lastRunAt: sql<Date | null>`(SELECT max(r.created_at) FROM runs r WHERE r.site_id = "sites"."id")`,
    })
    .from(sites)
    .where(ownSites(sites.id))
    .orderBy(asc(sites.name));
  return rows.map(publicSite);
}

async function siteRow(id: string): Promise<SiteRow & typeof sites.$inferSelect> {
  checkSite(asUuid(id, 'Site').toLowerCase(), 'Site');
  const [r] = await db.select().from(sites).where(eq(sites.id, asUuid(id, 'site'))).limit(1);
  if (!r) notFound('Site');
  return r;
}

export const getSite = async (id: string) => publicSite(await siteRow(id));

function parseSite(input: unknown): SiteInput {
  const r = SiteInputSchema.safeParse(input);
  if (!r.success) throw new HttpError(400, 'Invalid site', formatZodError(r.error));
  return r.data;
}

function siteValues(s: SiteInput) {
  const allowed = siteHosts({ baseUrl: s.baseUrl, allowedHosts: s.allowedHosts ?? [] });
  if (s.probeUrl && !hostAllowed(new URL(s.probeUrl).hostname, allowed)) throw new HttpError(400, 'Probe host is not allowed');
  try {
    compileTargets(s.targets ?? [], allowed);
  } catch (e) {
    if (e instanceof CompileError) throw new HttpError(400, e.message);
    throw e;
  }
  return {
    probeUrl: s.probeUrl ?? null,
    targets: s.targets ?? [],
    name: s.name,
    baseUrl: s.baseUrl.replace(/\/$/, ''),
    description: s.description ?? '',
    allowedHosts: s.allowedHosts ?? [],
    headers: s.headers ?? {},
    variables: s.variables ?? {},
    datasets: s.datasets ?? {},
    production: s.production ?? false,
    safety: s.safety ?? {},
  };
}

export async function createSite(input: unknown) {
  const [r] = await db.insert(sites).values(siteValues(parseSite(input))).returning();
  return publicSite(r);
}

export async function updateSite(id: string, input: unknown) {
  const cur = await siteRow(id);
  const s = parseSite({ ...cur, ...(input as object) });
  if (currentAccess().siteIds && siteHosts(cur).sort().join() !== siteHosts({ baseUrl: s.baseUrl, allowedHosts: s.allowedHosts ?? [] }).sort().join()) {
    throw new HttpError(403, 'This key is limited to specific sites and cannot change which hosts a site may reach');
  }
  if (!isDeepStrictEqual(effectiveSafety(cur), effectiveSafety(s))) {
    const live = await db.$count(runs, and(eq(runs.siteId, id), inArray(runs.status, LIVE_RUN_STATUSES)));
    if (live) throw new HttpError(409, 'A test is running on this site; stop it before changing the safety limits');
  }
  const [r] = await db
    .update(sites)
    .set({ ...siteValues(s), updatedAt: now() })
    .where(eq(sites.id, id))
    .returning();
  return publicSite(r);
}

export async function deleteSite(id: string) {
  await siteRow(id);
  const busy = await db.$count(runs, and(eq(runs.siteId, asUuid(id)), inArray(runs.status, ACTIVE_RUN_STATUSES)));
  if (busy) throw new HttpError(409, 'A test is running on this site; stop it first');
  await db.delete(sites).where(eq(sites.id, id));
  return { ok: true };
}

const summaryNum = (key: string) => sql<number | null>`(${runs.summary}->>${key})::float8`;

/** Benchmark history for a site (key metrics of finished runs). */
export async function siteBenchmark(siteId: string) {
  const site = await getSite(siteId);
  const items = await db
    .select({
      id: runs.id,
      name: runs.name,
      kind: runs.kind,
      status: runs.status,
      createdAt: runs.createdAt,
      isBaseline: runs.isBaseline,
      thresholdsPassed: runs.thresholdsPassed,
      planId: runs.planId,
      capacity: runs.capacity,
      latency: sql<Record<string, number | null> | null>`${runs.summary}->'latency'`,
      rpsAvg: summaryNum('rpsAvg'),
      rpsPeak: summaryNum('rpsPeak'),
      errorRate: summaryNum('errorRate'),
      requests: summaryNum('requests'),
      origin: sql<{ name: string }[] | null>`${runs.summary}->'origin'`,
      maxVus: summaryNum('maxVus'),
      durationSec: summaryNum('durationSec'),
    })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), inArray(runs.status, ['completed', 'stopped']), ne(runs.kind, 'debug')))
    .orderBy(desc(runs.createdAt))
    .limit(200);
  const baseline = items.find((i) => i.isBaseline) ?? null;
  const capacityRuns = items.filter((i) => i.capacity?.maxHealthy);
  return {
    site,
    runs: items,
    baseline,
    best: {
      p95: items.reduce<number | null>((a, i) => (i.latency?.p95 != null && (a === null || i.latency.p95 < a) ? i.latency.p95 : a), null),
      rpsPeak: items.reduce((a, i) => Math.max(a, i.rpsPeak ?? 0), 0),
      capacityRps: capacityRuns.reduce((a, i) => Math.max(a, i.capacity!.maxHealthy.rps ?? 0), 0) || null,
    },
  };
}

/** Fetches a page once and extracts its structure for MCP / workflow design. */
export async function probeSite(siteId: string, urlOrPath: string, method = 'GET') {
  const site = await siteRow(siteId);
  const url = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : site.baseUrl.replace(/\/$/, '') + (urlOrPath.startsWith('/') ? '' : '/') + urlOrPath;
  const host = new URL(url).hostname;
  if (!hostAllowed(host, siteHosts(site))) throw new HttpError(400, `${host} is not among this site's allowed hosts`);
  const started = Date.now();
  const signal = AbortSignal.timeout(15000);
  const headers = new Headers({ 'User-Agent': 'LoadLab/1.0 probe', ...(site.headers ?? {}) });
  let at = url;
  let res: Response;
  // every hop is checked: a redirect must not reach a host the site does not list, nor carry the site's headers there
  for (let hop = 0; ; hop++) {
    res = await fetch(at, { method, redirect: 'manual', headers, signal });
    const location = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get('location') : null;
    if (!location) break;
    await res.body?.cancel();
    const next = URL.canParse(location, at) ? new URL(location, at) : null;
    if (!next || !['http:', 'https:'].includes(next.protocol) || !hostAllowed(next.hostname, siteHosts(site))) {
      throw new HttpError(400, `The page redirects to ${next?.hostname || 'an invalid address'}, which is not among this site's allowed hosts`);
    }
    if (hop === 9) throw new HttpError(400, 'The page redirects too many times');
    if (res.status === 303 || (method === 'POST' && res.status < 303)) method = 'GET';
    // as fetch does when it follows redirects itself
    if (next.origin !== new URL(at).origin) for (const name of ['authorization', 'cookie']) headers.delete(name);
    at = next.toString();
  }
  const ms = Date.now() - started;
  const ct = res.headers.get('content-type') ?? '';
  const text = (await res.text()).slice(0, 2_000_000);
  const out: any = {
    url,
    finalUrl: res.url,
    status: res.status,
    durationMs: ms,
    contentType: ct,
    sizeBytes: text.length,
    headers: Object.fromEntries([...res.headers.entries()].filter(([k]) => /^(content-type|cache-control|server|set-cookie|location|x-powered-by|cf-cache-status|age)$/i.test(k))),
  };
  if (ct.includes('json')) {
    out.jsonPreview = text.slice(0, 4000);
  } else if (ct.includes('html')) {
    out.title = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1]?.trim() ?? null;
    const links = new Map<string, string>();
    for (const m of text.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      if (links.size >= 120) break;
      const href = m[1].trim();
      if (/^(mailto|tel|javascript):/i.test(href)) continue;
      let abs: string;
      try {
        abs = new URL(href, res.url).toString();
      } catch {
        continue;
      }
      if (!hostAllowed(new URL(abs).hostname, siteHosts(site))) continue;
      const label = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!links.has(abs)) links.set(abs, label);
    }
    out.links = [...links.entries()].map(([href, text]) => ({ href, text }));
    out.forms = [...text.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].slice(0, 20).map((m) => ({
      action: /action=["']([^"']*)["']/i.exec(m[1])?.[1] ?? '',
      method: (/method=["']([^"']*)["']/i.exec(m[1])?.[1] ?? 'GET').toUpperCase(),
      inputs: [...m[2].matchAll(/<(?:input|select|textarea)\b[^>]*name=["']([^"']+)["'][^>]*>/gi)].map((i) => {
        const type = /type=["']([^"']+)["']/i.exec(i[0])?.[1] ?? 'text';
        const value = /value=["']([^"']*)["']/i.exec(i[0])?.[1];
        return { name: i[1], type, ...(type === 'hidden' && value !== undefined ? { value: value.slice(0, 80) } : {}) };
      }),
    }));
    out.assets = {
      scripts: (text.match(/<script\b[^>]*src=/gi) ?? []).length,
      stylesheets: (text.match(/<link\b[^>]*stylesheet/gi) ?? []).length,
      images: (text.match(/<img\b/gi) ?? []).length,
    };
    out.htmlPreview = text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '').replace(/\s+/g, ' ').slice(0, 3000);
  } else {
    out.textPreview = text.slice(0, 2000);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

type WorkflowStatus = (typeof workflows.$inferSelect)['status'];

const workflowWithSite = { ...getTableColumns(workflows), siteName: sites.name };

export const loadWorkflow = async (id: string): Promise<WorkflowRow | null> => {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [r] = await db.select({ id: workflows.id, siteId: workflows.siteId, name: workflows.name, status: workflows.status, definition: workflows.definition }).from(workflows).where(eq(workflows.id, id)).limit(1);
  return r && (!r.siteId || canUseSite(r.siteId)) ? r : null;
};

export async function listWorkflows(f: { siteId?: string; status?: string } = {}) {
  const conds: (SQL | undefined)[] = [];
  if (f.siteId) conds.push(or(eq(workflows.siteId, asUuid(f.siteId, 'site')), isNull(workflows.siteId)));
  const own = ownSites(workflows.siteId);
  if (own) conds.push(or(own, isNull(workflows.siteId)));
  conds.push(f.status ? eq(workflows.status, f.status as WorkflowStatus) : ne(workflows.status, 'archived'));
  return db
    .select(workflowWithSite)
    .from(workflows)
    .leftJoin(sites, eq(sites.id, workflows.siteId))
    .where(and(...conds))
    .orderBy(desc(workflows.updatedAt));
}

export async function getWorkflow(id: string) {
  const [r] = await db.select(workflowWithSite).from(workflows).leftJoin(sites, eq(sites.id, workflows.siteId)).where(eq(workflows.id, asUuid(id, 'workflow'))).limit(1);
  if (!r) notFound('Workflow');
  if (r.siteId) checkSite(r.siteId, 'Workflow');
  return r;
}

export async function validateWorkflow(definition: unknown, siteId?: string | null) {
  try {
    const def = parseWorkflowDefinition(definition);
    const steps = await inlineIncludes(def.steps, loadWorkflow);
    const errors: string[] = [];
    const warnings: string[] = [];
    if (siteId) checkStaticHosts(steps, siteHosts(await siteRow(siteId)), errors);
    const reqs = countRequests(steps);
    if (!reqs) warnings.push('Workflow has no HTTP requests');
    if (!JSON.stringify(def.steps).includes('"think"')) warnings.push('No think time: generates far more aggressive load than a real user');
    return { ok: errors.length === 0, errors, warnings, requestCount: reqs, resolvedSteps: steps };
  } catch (e) {
    if (e instanceof CompileError) return { ok: false, errors: e.errors, warnings: [], requestCount: 0, resolvedSteps: [] };
    throw e;
  }
}

interface WorkflowInput {
  name: string;
  description?: string;
  siteId?: string | null;
  definition: unknown;
  tags?: string[];
  status?: WorkflowStatus;
}

function parseDefinition(def: unknown) {
  try {
    return parseWorkflowDefinition(def);
  } catch (e) {
    if (e instanceof CompileError) throw new HttpError(400, 'Invalid workflow', e.errors);
    throw e;
  }
}

export async function createWorkflow(input: WorkflowInput, source: string) {
  if (!input?.name?.trim()) throw new HttpError(400, 'Name is required');
  const def = parseDefinition(input.definition);
  checkWorkflowWrite(input.siteId);
  if (input.siteId) await siteRow(input.siteId);
  const status: WorkflowStatus = source === 'mcp' ? 'draft' : (input.status ?? 'draft');
  const created = await db.transaction(async (tx) => {
    const [w] = await tx
      .insert(workflows)
      .values({ siteId: input.siteId ?? null, name: input.name.trim(), description: input.description ?? '', status, definition: def, tags: input.tags ?? [], source })
      .returning();
    await tx.insert(workflowVersions).values({ workflowId: w.id, version: 1, definition: def, source });
    return w;
  });
  return getWorkflow(created.id);
}

export async function updateWorkflow(id: string, patch: Partial<WorkflowInput>, source: string) {
  const cur = await getWorkflow(id);
  checkWorkflowWrite(cur.siteId);
  if (patch.siteId !== undefined) checkWorkflowWrite(patch.siteId);
  if (source === 'mcp' && cur.status !== 'draft') {
    throw new HttpError(409, 'MCP can only edit draft workflows. To change an active workflow, create a draft copy with duplicate_workflow.');
  }
  const def = patch.definition !== undefined ? parseDefinition(patch.definition) : cur.definition;
  const defChanged = JSON.stringify(def) !== JSON.stringify(cur.definition);
  if (patch.siteId) await siteRow(patch.siteId);
  const version = defChanged ? cur.version + 1 : cur.version;
  await db.transaction(async (tx) => {
    await tx
      .update(workflows)
      .set({
        name: patch.name?.trim() || cur.name,
        description: patch.description ?? cur.description,
        siteId: patch.siteId === undefined ? cur.siteId : patch.siteId,
        definition: def,
        tags: patch.tags ?? cur.tags,
        status: source === 'mcp' ? 'draft' : (patch.status ?? cur.status),
        version,
        updatedAt: now(),
      })
      .where(eq(workflows.id, id));
    if (defChanged) await tx.insert(workflowVersions).values({ workflowId: id, version, definition: def, source });
  });
  return getWorkflow(id);
}

export async function duplicateWorkflow(id: string, source: string, name?: string) {
  const cur = await getWorkflow(id);
  return createWorkflow({ name: name || `${cur.name} (copy)`, description: cur.description, siteId: cur.siteId, definition: cur.definition, tags: cur.tags, status: 'draft' }, source);
}

export async function deleteWorkflow(id: string) {
  checkWorkflowWrite((await getWorkflow(id)).siteId);
  const used = await db
    .select({ name: testPlans.name })
    .from(testPlans)
    .where(sql`${testPlans.config}->'flows' @> ${JSON.stringify([{ workflowId: id }])}::jsonb`);
  if (used.length) {
    await db.update(workflows).set({ status: 'archived', updatedAt: now() }).where(eq(workflows.id, id));
    return { ok: true, archived: true, message: `Archived because it is used in plans: ${used.map((u) => u.name).join(', ')}` };
  }
  await db.delete(workflows).where(eq(workflows.id, id));
  return { ok: true };
}

export async function workflowVersionList(id: string) {
  await getWorkflow(id);
  return db
    .select({ version: workflowVersions.version, source: workflowVersions.source, createdAt: workflowVersions.createdAt, definition: workflowVersions.definition })
    .from(workflowVersions)
    .where(eq(workflowVersions.workflowId, asUuid(id, 'workflow')))
    .orderBy(desc(workflowVersions.version))
    .limit(50);
}

// ---------------------------------------------------------------------------
// Test plans
// ---------------------------------------------------------------------------

type PlanStatus = (typeof testPlans.$inferSelect)['status'];

const planWithSite = {
  ...getTableColumns(testPlans),
  siteName: sites.name,
  lastRun: sql<Record<string, unknown> | null>`(
    SELECT json_build_object('id', r.id, 'status', r.status, 'createdAt', r.created_at,
                             'p95', r.summary->'latency'->'p95', 'errorRate', r.summary->'errorRate')
      FROM runs r WHERE r.plan_id = ${testPlans.id} ORDER BY r.created_at DESC LIMIT 1)`,
};

export async function listPlans(f: { siteId?: string; status?: string } = {}) {
  const conds: (SQL | undefined)[] = [ownSites(testPlans.siteId)];
  if (f.siteId) conds.push(eq(testPlans.siteId, asUuid(f.siteId, 'site')));
  if (f.status) conds.push(eq(testPlans.status, f.status as PlanStatus));
  return db
    .select(planWithSite)
    .from(testPlans)
    .innerJoin(sites, eq(sites.id, testPlans.siteId))
    .where(and(...conds))
    .orderBy(desc(testPlans.updatedAt));
}

export async function getPlan(id: string) {
  const [r] = await db.select(planWithSite).from(testPlans).innerJoin(sites, eq(sites.id, testPlans.siteId)).where(eq(testPlans.id, asUuid(id, 'plan'))).limit(1);
  if (!r) notFound('Plan');
  checkSite(r.siteId, 'Plan');
  return r;
}

function validateCron(expr: string | null | undefined, safety: EffectiveSafety) {
  if (!expr) return null;
  let next: Date[];
  try {
    next = CronExpressionParser.parse(expr).take(100).map((d) => d.toDate());
  } catch {
    throw new HttpError(400, `Invalid cron expression: ${expr}`);
  }
  const { hours } = safety;
  if (hours && !next.some((d) => minutesOpen(hours, d))) {
    throw new HttpError(400, `The schedule never falls into the site's allowed hours (${hours.start}-${hours.end} ${hours.timeZone})`);
  }
  return expr;
}

async function checkPlan(siteId: string, cfg: unknown): Promise<PlanConfig> {
  const site = await siteRow(siteId);
  try {
    const { plan } = await compileRun(site, cfg, loadWorkflow);
    return plan;
  } catch (e) {
    if (e instanceof CompileError) throw new HttpError(400, 'Invalid plan', e.errors);
    throw e;
  }
}

interface PlanInput {
  name: string;
  siteId: string;
  config: unknown;
  notes?: string;
  schedule?: string | null;
  status?: PlanStatus;
}

export async function createPlan(input: PlanInput, source: string) {
  if (!input?.name?.trim()) throw new HttpError(400, 'Name is required');
  const cfg = await checkPlan(input.siteId, input.config);
  const [r] = await db
    .insert(testPlans)
    .values({
      siteId: input.siteId,
      name: input.name.trim(),
      status: source === 'mcp' ? 'draft' : (input.status ?? 'ready'),
      config: cfg,
      notes: input.notes ?? '',
      source,
      schedule: source === 'mcp' ? null : validateCron(input.schedule, effectiveSafety(await siteRow(input.siteId))),
    })
    .returning({ id: testPlans.id });
  return getPlan(r.id);
}

export async function updatePlan(id: string, patch: Partial<PlanInput>, source: string) {
  const cur = await getPlan(id);
  if (source === 'mcp' && cur.status !== 'draft') throw new HttpError(409, 'MCP can only edit draft plans');
  const siteId = patch.siteId ?? cur.siteId;
  const cfg = patch.config !== undefined || patch.siteId ? await checkPlan(siteId, patch.config ?? cur.config) : cur.config;
  await db
    .update(testPlans)
    .set({
      name: patch.name?.trim() || cur.name,
      siteId,
      config: cfg,
      notes: patch.notes ?? cur.notes,
      schedule: source === 'mcp' || patch.schedule === undefined ? cur.schedule : validateCron(patch.schedule, effectiveSafety(await siteRow(siteId))),
      scheduleError: patch.schedule === undefined ? undefined : null,
      status: source === 'mcp' ? 'draft' : (patch.status ?? cur.status),
      updatedAt: now(),
    })
    .where(eq(testPlans.id, id));
  return getPlan(id);
}

export async function deletePlan(id: string) {
  await getPlan(id);
  await db.delete(testPlans).where(eq(testPlans.id, id));
  return { ok: true };
}

/** Compiles the plan and returns a preview (without running it). */
export async function previewPlan(siteId: string, cfg: unknown) {
  const site = await siteRow(siteId);
  try {
    const { runner, plan } = await compileRun(site, cfg, loadWorkflow);
    return { ok: true, errors: [], placement: runner.meta.testServers ? (await placementProblems(plan, runner)).reasons : [], plan, meta: runner.meta, workersOnline: await onlineWorkers(), browserWorkersOnline: await onlineWorkers(true), options: runner.options, flows: runner.flows.map((f) => ({ name: f.name, engine: f.engine, weight: f.weight, requests: countRequests(f.steps) })) };
  } catch (e) {
    if (e instanceof CompileError) return { ok: false, errors: e.errors };
    throw e;
  }
}

const sha256 = (...parts: (string | null)[]) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const startedColumns = { id: runs.id, name: runs.name, kind: runs.kind, status: runs.status, createdAt: runs.createdAt, externalRef: runs.externalRef };
type StartedRow = Pick<typeof runs.$inferSelect, keyof typeof startedColumns>;
const startedRun = (r: StartedRow, replayed: boolean) => ({ ...r, url: `${config.publicUrl}/runs/${r.id}`, replayed });
type StartFields = Pick<typeof runs.$inferInsert, 'externalRef' | 'idempotencyKey' | 'idempotencyRequest'>;

/**
 * Starts a run, or answers with the run that the same caller already started with this key. `action` says what is started.
 * The unique column decides between requests that arrive at the same time.
 */
async function startOnce(action: string, start: StartOptions, enqueue: (fields: StartFields) => Promise<StartedRow | null>) {
  const externalRef = start.externalRef?.trim() || null;
  if (start.idempotencyKey === undefined) return startedRun((await enqueue({ externalRef }))!, false);
  if (!/^[\x21-\x7e]{1,200}$/.test(start.idempotencyKey)) throw new HttpError(400, 'Idempotency-Key must be 1 to 200 visible ASCII characters');
  const idempotencyKey = sha256(currentAccess().id, start.idempotencyKey);
  const idempotencyRequest = sha256(action, externalRef);
  const existing = async () => {
    const [r] = await db.select({ ...startedColumns, request: runs.idempotencyRequest }).from(runs).where(eq(runs.idempotencyKey, idempotencyKey));
    if (!r) return null;
    const { request, ...row } = r;
    if (request !== idempotencyRequest) throw new HttpError(409, 'This Idempotency-Key was already used for a different request');
    return startedRun(row, true);
  };
  const before = await existing();
  if (before) return before;
  const r = await enqueue({ externalRef, idempotencyKey, idempotencyRequest });
  return r ? startedRun(r, false) : (await existing())!;
}

async function placementProblems(plan: PlanConfig, runner: RunnerConfig) {
  const { testServers: ids = [], label } = plan.options.runOn!;
  const states = await testServerStates();
  return { states, reasons: pick(states, { ids, label, count: runner.meta.testServers }, runner).reasons };
}

/** Refuses a run that its test servers could not take now. That they are busy is fine: the run waits for them. */
async function checkTestServers(plan: PlanConfig, runner: RunnerConfig, siteName: string) {
  const { testServers: ids = [], label } = plan.options.runOn!;
  const { reasons, states } = await placementProblems(plan, runner);
  if (!reasons.length) return;
  await rememberWanted(states.filter((s) => (label ? s.labels.includes(label) : ids.includes(s.id))), runner.allowedHosts, siteName);
  throw new HttpError(409, reasons[0], reasons.length > 1 ? reasons.slice(1) : undefined);
}

/** Returns null if another request with the same idempotency key was faster. */
async function enqueueRun(opts: { site: SiteRow; planId: string | null; name: string; cfg: unknown; trigger: string; fields: StartFields }): Promise<StartedRow | null> {
  let compiled;
  try {
    compiled = await compileRun(opts.site, opts.cfg, loadWorkflow);
  } catch (e) {
    if (e instanceof CompileError) throw new HttpError(400, 'Could not start test', e.errors);
    throw e;
  }
  const refused = startRefusal(compiled.runner.meta.safety, compiled.runner.meta.estDurationSec);
  if (refused) throw new HttpError(409, refused);
  const { shards, testServers } = compiled.runner.meta;
  if (testServers) await checkTestServers(compiled.plan, compiled.runner, opts.site.name);
  const own = shards - testServers;
  if (own > 1 || testServers) {
    const online = await onlineWorkers();
    if (own > online) throw new HttpError(409, `This test needs ${own} workers, but only ${online} are online`);
    // even without load of its own, LoadLab has to collect the results
    if (!online) throw new HttpError(409, 'No worker of LoadLab is online to collect the results');
  }
  const browser = compiled.runner.meta.browserVus > 0;
  if (browser) {
    const online = await onlineWorkers(true);
    if (online === 0) throw new HttpError(409, 'This test runs browser workflows, but no worker with a browser (Chromium) is online');
    if (shards > online) throw new HttpError(409, `This test needs ${shards} workers with a browser, but only ${online} are online`);
  }
  const [r] = await db
    .insert(runs)
    .values({
      planId: opts.planId,
      siteId: opts.site.id,
      name: opts.name,
      kind: compiled.plan.profile.kind,
      status: 'queued',
      trigger: opts.trigger,
      config: compiled.runner,
      planSnapshot: compiled.plan,
      shards,
      testServerCount: testServers,
      testServerIds: compiled.plan.options.runOn?.testServers ?? [],
      testServerLabel: compiled.plan.options.runOn?.label ?? null,
      browser,
      ...opts.fields,
    })
    .onConflictDoNothing({ target: runs.idempotencyKey })
    .returning(startedColumns);
  if (!r) return null;
  const wake = own ? keys.queueWake : keys.remoteWake;
  await redis.lpush(wake, r.id);
  await redis.ltrim(wake, 0, 50);
  return r;
}

export async function startPlan(id: string, trigger: string, start: StartOptions = {}) {
  const plan = await getPlan(id);
  const site = await siteRow(plan.siteId);
  const name = `${plan.name} · ${PROFILE_LABELS[plan.config.profile.kind] ?? plan.config.profile.kind}`;
  const res = await startOnce(`plan ${plan.id}`, start, (fields) => enqueueRun({ site, planId: plan.id, name, cfg: plan.config, trigger, fields }));
  if (plan.status === 'draft' && trigger === 'panel') await db.update(testPlans).set({ status: 'ready', updatedAt: now() }).where(eq(testPlans.id, id));
  return res;
}

/** Runs a single workflow with 1 VU / 1 iteration and a detailed trace. */
export async function debugWorkflow(workflowId: string, siteId: string, iterations = 1, start: StartOptions = {}) {
  const wf = await getWorkflow(workflowId);
  const site = await siteRow(siteId);
  return startOnce(`debug ${wf.id} ${site.id} ${iterations}`, start, (fields) =>
    enqueueRun({
      site,
      planId: null,
      name: `${wf.name} · Debug`,
      cfg: { flows: [{ workflowId, weight: 1 }], profile: { kind: 'debug', iterations: Math.min(5, Math.max(1, iterations)) } },
      trigger: 'panel',
      fields,
    }),
  );
}

export async function rerun(runId: string, trigger: string, start: StartOptions = {}) {
  const [r] = await db.select({ siteId: runs.siteId, planId: runs.planId, name: runs.name, planSnapshot: runs.planSnapshot }).from(runs).where(eq(runs.id, asUuid(runId, 'run'))).limit(1);
  if (!r) notFound('Run');
  checkSite(r.siteId, 'Run');
  const site = await siteRow(r.siteId);
  return startOnce(`rerun ${runId.toLowerCase()}`, start, (fields) => enqueueRun({ site, planId: r.planId, name: r.name, cfg: r.planSnapshot, trigger, fields }));
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

const runListColumns = {
  id: runs.id,
  planId: runs.planId,
  siteId: runs.siteId,
  siteName: sites.name,
  name: runs.name,
  kind: runs.kind,
  status: runs.status,
  trigger: runs.trigger,
  externalRef: runs.externalRef,
  workerId: runs.workerId,
  shards: runs.shards,
  testServerCount: runs.testServerCount,
  testServerIds: runs.testServerIds,
  testServerLabel: runs.testServerLabel,
  thresholdsPassed: runs.thresholdsPassed,
  stopReason: runs.stopReason,
  error: runs.error,
  isBaseline: runs.isBaseline,
  createdAt: runs.createdAt,
  startedAt: runs.startedAt,
  finishedAt: runs.finishedAt,
  capacity: runs.capacity,
};

export async function listRuns(f: { siteId?: string; status?: string; planId?: string; externalRef?: string; limit?: number } = {}) {
  const conds: (SQL | undefined)[] = [ownSites(runs.siteId)];
  if (f.siteId) conds.push(eq(runs.siteId, asUuid(f.siteId, 'site')));
  if (f.planId) conds.push(eq(runs.planId, asUuid(f.planId, 'plan')));
  if (f.externalRef) conds.push(eq(runs.externalRef, f.externalRef));
  if (f.status === 'active') conds.push(inArray(runs.status, ACTIVE_RUN_STATUSES));
  else if (f.status) conds.push(eq(runs.status, f.status as (typeof runs.$inferSelect)['status']));
  return db
    .select({
      ...runListColumns,
      brief: sql<Record<string, any>>`json_build_object(
        'requests', ${runs.summary}->'requests', 'errorRate', ${runs.summary}->'errorRate',
        'p95', ${runs.summary}->'latency'->'p95', 'rpsAvg', ${runs.summary}->'rpsAvg',
        'maxVus', ${runs.summary}->'maxVus', 'warnings', ${runs.summary}->'warnings')`,
    })
    .from(runs)
    .innerJoin(sites, eq(sites.id, runs.siteId))
    .where(and(...conds))
    .orderBy(desc(runs.createdAt))
    .limit(Math.min(500, f.limit ?? 100));
}

export async function getRun(id: string) {
  const [r] = await db
    .select({ ...runListColumns, summary: runs.summary, planSnapshot: runs.planSnapshot, config: runs.config, logs: runs.logs })
    .from(runs)
    .innerJoin(sites, eq(sites.id, runs.siteId))
    .where(eq(runs.id, asUuid(id, 'run')))
    .limit(1);
  if (!r) notFound('Run');
  checkSite(r.siteId, 'Run');
  const { config: cfg, planSnapshot, ...rest } = r;
  const out: Record<string, any> = {
    ...rest,
    plan: planSnapshot,
    meta: cfg?.meta,
    flows: (cfg?.flows ?? []).map((f) => ({ name: f.name, weight: f.weight, workflowId: f.id })),
  };
  if ((LIVE_RUN_STATUSES as readonly string[]).includes(r.status)) {
    const steps = await redis.get(keys.steps(id));
    if (steps) out.liveSteps = JSON.parse(steps);
  }
  return out;
}

/** Per-second series. Keys are returned in the same format as the live stream (SSE) (snake_case). */
export async function runMetricsList(id: string) {
  await runStatus(id);
  const m = runMetrics;
  return db
    .select({
      t: m.t,
      ts: m.ts,
      vus: m.vus,
      rps: m.rps,
      iters: m.iters,
      err_rate: m.errRate,
      avg: m.avg,
      p50: m.p50,
      p90: m.p90,
      p95: m.p95,
      p99: m.p99,
      max: m.max,
      bytes_in: m.bytesIn,
      bytes_out: m.bytesOut,
      dropped: m.dropped,
      checks_fail: m.checksFail,
      gen_cpu: m.genCpu,
      resource: m.resource,
    })
    .from(m)
    .where(eq(m.runId, asUuid(id, 'run')))
    .orderBy(asc(m.t));
}

async function runStatus(id: string) {
  const [r] = await db.select({ status: runs.status, siteId: runs.siteId }).from(runs).where(eq(runs.id, asUuid(id, 'run'))).limit(1);
  if (!r) notFound('Run');
  checkSite(r.siteId, 'Run');
  return r;
}

export async function stopRun(id: string, force = false) {
  const r = await runStatus(id);
  if (r.status === 'queued') {
    await db
      .update(runs)
      .set({ status: 'canceled', finishedAt: now(), stopReason: 'Canceled while queued' })
      .where(and(eq(runs.id, id), eq(runs.status, 'queued')));
    await redis.publish(keys.live(id), JSON.stringify({ type: 'status', data: { status: 'canceled', done: true } }));
    return { ok: true, status: 'canceled' };
  }
  if (!(LIVE_RUN_STATUSES as readonly string[]).includes(r.status)) return { ok: false, status: r.status, message: 'Run has already finished' };
  await db
    .update(runs)
    .set({ status: 'stopping', stopReason: sql`COALESCE(${runs.stopReason}, 'Stopped by user')` })
    .where(and(eq(runs.id, id), inArray(runs.status, ['starting', 'running'])));
  await signal(id, force ? 'kill' : 'stop');
  return { ok: true, status: 'stopping' };
}

export async function deleteRun(id: string) {
  const r = await runStatus(id);
  if ((LIVE_RUN_STATUSES as readonly string[]).includes(r.status)) throw new HttpError(409, 'A running run cannot be deleted; stop it first');
  await db.delete(runs).where(eq(runs.id, id));
  return { ok: true };
}

export async function setBaseline(id: string, value: boolean) {
  const r = await runStatus(id);
  await db.transaction(async (tx) => {
    if (value) await tx.update(runs).set({ isBaseline: false }).where(and(eq(runs.siteId, r.siteId), eq(runs.isBaseline, true)));
    await tx.update(runs).set({ isBaseline: value }).where(eq(runs.id, id));
  });
  return { ok: true };
}

export async function regressionGate(id: string, input: unknown) {
  const parsed = GateSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'Invalid gate limits', formatZodError(parsed.error));
  const limits = parsed.data;
  const fields = { id: runs.id, siteId: runs.siteId, status: runs.status, kind: runs.kind, summary: runs.summary };
  const [current] = await db.select(fields).from(runs).where(eq(runs.id, asUuid(id, 'run')));
  if (!current) notFound('Run');
  checkSite(current.siteId, 'Run');
  const [reference] = await db.select(fields).from(runs).where(and(
    eq(runs.siteId, current.siteId), ne(runs.id, id),
    limits.baselineId ? eq(runs.id, limits.baselineId) : eq(runs.isBaseline, true),
  )).limit(1);
  if (!reference) notFound('Baseline');
  if ([current, reference].some((r) => r.status !== 'completed' || r.kind === 'debug' || !r.summary?.requests)) {
    throw new HttpError(409, 'Gate requires two completed load runs with requests');
  }
  const elsewhere = differentPlaces(reference.summary, current.summary);
  if (elsewhere) throw new HttpError(409, `These runs cannot be compared: they were sent from different places (${elsewhere})`);
  return { id, baselineId: reference.id, ...evaluateGate(reference.summary!, current.summary!, limits) };
}

export async function compareRuns(a: string, b: string) {
  const [ra, rb, ma, mb] = await Promise.all([getRun(a), getRun(b), runMetricsList(a), runMetricsList(b)]);
  const pick = (r: Record<string, any>) => ({
    p50: r.summary?.latency?.p50 ?? null,
    p95: r.summary?.latency?.p95 ?? null,
    p99: r.summary?.latency?.p99 ?? null,
    avg: r.summary?.latency?.avg ?? null,
    rpsAvg: r.summary?.rpsAvg ?? null,
    rpsPeak: r.summary?.rpsPeak ?? null,
    errorRate: r.summary?.errorRate ?? null,
    requests: r.summary?.requests ?? null,
    maxVus: r.summary?.maxVus ?? null,
    capacityRps: r.capacity?.maxHealthy?.rps ?? null,
  });
  const ka = pick(ra);
  const kb = pick(rb);
  const delta: Record<string, number | null> = {};
  for (const k of Object.keys(ka) as (keyof typeof ka)[]) {
    const x = ka[k];
    const y = kb[k];
    delta[k] = x !== null && y !== null && x !== 0 ? Math.round(((y - x) / x) * 1000) / 10 : null;
  }
  const side = (r: Record<string, any>, metrics: unknown, kpi: typeof ka): Record<string, any> => ({ ...r, logs: undefined, metrics, kpi });
  return { a: side(ra, ma, ka), b: side(rb, mb, kb), deltaPct: delta, warnings: comparisonWarnings(ra.summary, rb.summary) };
}

// ---------------------------------------------------------------------------
// Overview and system
// ---------------------------------------------------------------------------

export async function overview() {
  const [nSites, wfActive, wfDraft, plansDraft, plans, runsAll, runs7d, runsActive] = await Promise.all([
    db.$count(sites),
    db.$count(workflows, eq(workflows.status, 'active')),
    db.$count(workflows, eq(workflows.status, 'draft')),
    db.$count(testPlans, eq(testPlans.status, 'draft')),
    db.$count(testPlans),
    db.$count(runs),
    db.$count(runs, sql`${runs.createdAt} > now() - interval '7 days'`),
    db.$count(runs, inArray(runs.status, ACTIVE_RUN_STATUSES)),
  ]);
  const [active, recent, wfDrafts, planDrafts, nodes] = await Promise.all([
    listRuns({ status: 'active', limit: 20 }),
    listRuns({ limit: 10 }),
    listWorkflows({ status: 'draft' }),
    listPlans({ status: 'draft' }),
    listNodes(),
  ]);
  const drafts = [
    ...wfDrafts.slice(0, 10).map((w) => ({ type: 'workflow', id: w.id, name: w.name, source: w.source, updatedAt: w.updatedAt })),
    ...planDrafts.slice(0, 10).map((p) => ({ type: 'plan', id: p.id, name: p.name, source: p.source, updatedAt: p.updatedAt })),
  ];
  return {
    counts: { sites: nSites, workflows_active: wfActive, workflows_draft: wfDraft, plans_draft: plansDraft, plans, runs: runsAll, runs_7d: runs7d, runs_active: runsActive },
    active,
    recent,
    drafts,
    workers: nodes.filter((n) => n.role === 'worker'),
  };
}

/** Workers with a live heartbeat (what a distributed run can use). */
async function onlineWorkers(browserOnly = false): Promise<number> {
  return (await listNodes()).filter((n) => n.role === 'worker' && n.online && (!browserOnly || n.browser)).length;
}

async function listNodes() {
  const all = await redis.hgetall(keys.nodes);
  const ts = Date.now();
  const out: any[] = [];
  for (const [id, raw] of Object.entries(all)) {
    try {
      const n = JSON.parse(raw);
      const age = ts - Date.parse(n.at);
      if (age > 5 * 60_000) {
        await redis.hdel(keys.nodes, id);
        continue;
      }
      out.push({ ...n, online: age < 20_000 });
    } catch {
      await redis.hdel(keys.nodes, id);
    }
  }
  return out.sort((a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id));
}

function parseRedisInfo(info: string) {
  const o: Record<string, string> = {};
  for (const line of info.split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0 && !line.startsWith('#')) o[line.slice(0, i)] = line.slice(i + 1);
  }
  return o;
}

export async function systemStatus() {
  const nodes = await listNodes();
  // System catalog queries aren't part of the schema; they stay as raw SQL
  const pgInfo = (
    await db.execute<{ db_size: number; version: string; connections: number }>(sql`
      SELECT pg_database_size(current_database())::bigint AS db_size, version() AS version,
             (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections`)
  ).rows[0];
  const tables = (
    await db.execute<{ name: string; bytes: number; rows: number }>(sql`
      SELECT c.relname AS name, pg_total_relation_size(c.oid)::bigint AS bytes, GREATEST(c.reltuples, 0)::bigint AS rows
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY bytes DESC`)
  ).rows;
  const info = parseRedisInfo(await redis.info());
  let disk: { path: string; totalBytes: number; freeBytes: number } | null = null;
  try {
    fs.mkdirSync(config.workDir, { recursive: true });
    const st = fs.statfsSync(config.workDir);
    disk = { path: config.workDir, totalBytes: st.blocks * st.bsize, freeBytes: st.bavail * st.bsize };
  } catch {
    /* not supported */
  }
  const runStats = await db.select({ status: runs.status, count: count() }).from(runs).groupBy(runs.status);
  return {
    nodes,
    postgres: { version: String(pgInfo.version).split(' ').slice(0, 2).join(' '), dbSizeBytes: Number(pgInfo.db_size), connections: Number(pgInfo.connections), tables },
    redis: {
      version: info.redis_version,
      usedMemoryBytes: Number(info.used_memory),
      peakMemoryBytes: Number(info.used_memory_peak),
      maxMemoryBytes: Number(info.maxmemory) || null,
      connectedClients: Number(info.connected_clients),
      opsPerSec: Number(info.instantaneous_ops_per_sec),
      keys: Object.entries(info)
        .filter(([k]) => /^db\d+$/.test(k))
        .reduce((a, [, v]) => a + Number(/keys=(\d+)/.exec(v)?.[1] ?? 0), 0),
      uptimeSec: Number(info.uptime_in_seconds),
    },
    disk,
    runs: Object.fromEntries(runStats.map((r) => [r.status, r.count])),
    metricRows: await db.$count(runMetrics),
    settings: await getSettings(),
    limits: config.limits,
  };
}

export async function getSettings() {
  const rows = await db.select().from(settings);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return { metricsRetentionDays: Number(s.metricsRetentionDays ?? 90), runsRetentionDays: Number(s.runsRetentionDays ?? 0) };
}

export async function updateSettings(input: { metricsRetentionDays?: number; runsRetentionDays?: number }) {
  for (const k of ['metricsRetentionDays', 'runsRetentionDays'] as const) {
    if (input[k] === undefined) continue;
    const v = Number(input[k]);
    if (!Number.isInteger(v) || v < 0 || v > 3650) throw new HttpError(400, `${k} must be an integer between 0 and 3650`);
    await db.insert(settings).values({ key: k, value: v }).onConflictDoUpdate({ target: settings.key, set: { value: v } });
  }
  return getSettings();
}

/** Cleans up old data. metrics: per-second series (summaries are kept), runs: the entire run. */
export async function cleanup(opts: { olderThanDays: number; mode: 'metrics' | 'runs' }) {
  const days = Math.max(0, Math.floor(opts.olderThanDays));
  let deleted = 0;
  if (opts.mode === 'runs') {
    const r = await db.delete(runs).where(and(olderThanDays(runs.finishedAt, days), eq(runs.isBaseline, false)));
    deleted = r.rowCount ?? 0;
  } else {
    const old = db.select({ id: runs.id }).from(runs).where(and(olderThanDays(runs.finishedAt, days), eq(runs.isBaseline, false)));
    const r = await db.delete(runMetrics).where(inArray(runMetrics.runId, old));
    deleted = r.rowCount ?? 0;
  }
  return { ok: true, deleted };
}

// ---------------------------------------------------------------------------
// API keys (REST and MCP)
// ---------------------------------------------------------------------------

export const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const newToken = () => `ll_${crypto.randomBytes(24).toString('base64url')}`;
export const tokenPrefix = (t: string) => t.slice(0, 7);

const tokenColumns = {
  id: apiTokens.id,
  name: apiTokens.name,
  prefix: apiTokens.prefix,
  scope: apiTokens.scope,
  siteIds: apiTokens.siteIds,
  expiresAt: apiTokens.expiresAt,
  previousExpiresAt: apiTokens.previousExpiresAt,
  createdAt: apiTokens.createdAt,
  lastUsedAt: apiTokens.lastUsedAt,
};

export async function listTokens() {
  return db.select(tokenColumns).from(apiTokens).orderBy(desc(apiTokens.createdAt));
}

function futureDate(s: string | null | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  if (d <= new Date()) throw new HttpError(400, 'The expiry date must be in the future');
  return d;
}

export async function createToken(input: unknown) {
  const p = TokenInputSchema.safeParse(input);
  if (!p.success) throw new HttpError(400, 'Invalid API key settings', formatZodError(p.error));
  const { name, scope, siteIds, expiresAt } = p.data;
  if (siteIds) {
    if (scope === 'admin') throw new HttpError(400, 'An admin key cannot be limited to sites; use "manage" or less');
    for (const id of siteIds) await siteRow(id);
  }
  const token = newToken();
  const [r] = await db
    .insert(apiTokens)
    .values({ name, scope, siteIds: siteIds ?? null, expiresAt: futureDate(expiresAt), tokenHash: hashToken(token), prefix: tokenPrefix(token) })
    .returning(tokenColumns);
  return { ...r, token };
}

/** Replaces the secret of a key; scope, sites and id stay. The old secret can keep working for a while. */
export async function rotateToken(id: string, input: unknown) {
  const p = RotateInputSchema.safeParse(input ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid rotation settings', formatZodError(p.error));
  const { overlapSec, expiresAt } = p.data;
  const token = newToken();
  const [r] = await db
    .update(apiTokens)
    .set({
      tokenHash: hashToken(token),
      prefix: tokenPrefix(token),
      // SET expressions read the row as it was, so this is the secret being replaced
      previousHash: overlapSec ? sql`${apiTokens.tokenHash}` : null,
      previousExpiresAt: overlapSec ? new Date(Date.now() + overlapSec * 1000) : null,
      expiresAt: expiresAt === undefined ? undefined : futureDate(expiresAt),
    })
    .where(eq(apiTokens.id, asUuid(id, 'API key')))
    .returning(tokenColumns);
  if (!r) notFound('API key');
  return { ...r, token };
}

export async function deleteToken(id: string) {
  await db.delete(apiTokens).where(eq(apiTokens.id, asUuid(id)));
  return { ok: true };
}

/** What a key may do, or null for an unknown, revoked or expired one. */
export async function verifyToken(token: string): Promise<Access | null> {
  if (!token) return null;
  if (config.mcpToken && token.length === config.mcpToken.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(config.mcpToken))) {
    return { id: 'env', name: 'MCP_TOKEN', scope: 'admin', siteIds: null };
  }
  const hash = hashToken(token);
  const [r] = await db
    .update(apiTokens)
    .set({ lastUsedAt: now() })
    .where(
      and(
        or(eq(apiTokens.tokenHash, hash), and(eq(apiTokens.previousHash, hash), gt(apiTokens.previousExpiresAt, sql`now()`))),
        or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, sql`now()`)),
      ),
    )
    .returning({ id: apiTokens.id, name: apiTokens.name, scope: apiTokens.scope, siteIds: apiTokens.siteIds });
  return r ?? null;
}

// ---------------------------------------------------------------------------
// Background: scheduler and janitor
// ---------------------------------------------------------------------------

export const schedulerTick = () => withAccess(SYSTEM, runScheduler);
export const janitorTick = () => withAccess(SYSTEM, runJanitor);

async function runScheduler() {
  // With multiple api replicas only one schedules (session-level advisory lock)
  const client = await pool.connect();
  try {
    const got = await client.query('SELECT pg_try_advisory_lock(777001) AS ok');
    if (!got.rows[0].ok) return;
    try {
      const plans = await db
        .select({ id: testPlans.id, name: testPlans.name, schedule: testPlans.schedule, lastScheduledAt: testPlans.lastScheduledAt, createdAt: testPlans.createdAt })
        .from(testPlans)
        .where(and(isNotNull(testPlans.schedule), eq(testPlans.status, 'ready')));
      for (const p of plans) {
        let prev: Date;
        try {
          prev = CronExpressionParser.parse(p.schedule!, { currentDate: new Date() }).prev().toDate();
        } catch {
          continue;
        }
        if (prev <= (p.lastScheduledAt ?? p.createdAt)) continue;
        await db.update(testPlans).set({ lastScheduledAt: now() }).where(eq(testPlans.id, p.id));
        if (await db.$count(runs, and(eq(runs.planId, p.id), inArray(runs.status, ACTIVE_RUN_STATUSES)))) continue;
        try {
          await startPlan(p.id, 'schedule');
          await db.update(testPlans).set({ scheduleError: null }).where(eq(testPlans.id, p.id));
          console.log(`[scheduler] plan started: ${p.name}`);
        } catch (err) {
          const e = err as HttpError;
          const scheduleError = [e.message, ...(Array.isArray(e.details) ? e.details : [])].join('; ').slice(0, 1000);
          await db.update(testPlans).set({ scheduleError }).where(eq(testPlans.id, p.id));
          console.error(`[scheduler] ${p.name}: ${scheduleError}`);
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock(777001)');
    }
  } finally {
    client.release();
  }
}

let lastRetention = 0;

async function runJanitor() {
  // runs whose worker has disappeared
  const orphans = await db
    .select({ id: runs.id, workerId: runs.workerId })
    .from(runs)
    .where(and(inArray(runs.status, LIVE_RUN_STATUSES), sql`${runs.createdAt} < now() - interval '30 seconds'`));
  for (const o of orphans) {
    const alive = o.workerId ? await redis.exists(keys.workerHb(o.workerId)) : 0;
    if (alive) continue;
    await db
      .update(runs)
      .set({ status: 'failed', finishedAt: now(), error: 'Worker not responding (crashed or restarted)' })
      .where(and(eq(runs.id, o.id), inArray(runs.status, LIVE_RUN_STATUSES)));
    await redis.publish(keys.live(o.id), JSON.stringify({ type: 'status', data: { status: 'failed', done: true } }));
    // helpers of a distributed run would otherwise keep sending load
    await signal(o.id, 'kill');
  }
  // hourly retention policy
  if (Date.now() - lastRetention > 3600_000) {
    lastRetention = Date.now();
    const s = await getSettings();
    if (s.metricsRetentionDays > 0) await cleanup({ olderThanDays: s.metricsRetentionDays, mode: 'metrics' });
    if (s.runsRetentionDays > 0) await cleanup({ olderThanDays: s.runsRetentionDays, mode: 'runs' });
  }
}
