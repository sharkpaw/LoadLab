import { config } from './config.js';
import {
  BROWSER_STEP_TYPES,
  formatZodError,
  HTTP_STEP_TYPES,
  PlanConfigSchema,
  WorkflowDefinitionSchema,
  type PlanConfig,
  type Profile,
  type Safety,
  type Step,
  type Target,
  type WorkflowDefinition,
} from './schemas.js';

import { hostAllowed, hostOf, siteHosts } from './hosts.js';
import { overridesMethod } from '../../k6/safety.js';
import { averageRequests, checkWrites, effectiveSafety, hoursLength, type EffectiveSafety } from './safety.js';

export { hostAllowed, hostOf, siteHosts };

export class CompileError extends Error {
  constructor(public errors: string[]) {
    super(errors.join('\n'));
  }
}

export interface SiteRow {
  targets?: Target[];
  production?: boolean;
  safety?: Safety;
  id: string;
  name: string;
  baseUrl: string;
  allowedHosts: string[];
  headers: Record<string, string>;
  variables: Record<string, string>;
  datasets: Record<string, Record<string, unknown>[]>;
}

export interface WorkflowRow {
  id: string;
  name: string;
  status: string;
  definition: WorkflowDefinition;
}

export type WorkflowLoader = (id: string) => Promise<WorkflowRow | null>;

export function parseWorkflowDefinition(def: unknown): WorkflowDefinition {
  const r = WorkflowDefinitionSchema.safeParse(def);
  if (!r.success) throw new CompileError(formatZodError(r.error));
  return r.data;
}

export function parsePlanConfig(cfg: unknown): PlanConfig {
  const r = PlanConfigSchema.safeParse(cfg);
  if (!r.success) throw new CompileError(formatZodError(r.error));
  return r.data;
}

/** Replaces include steps with the referenced workflow's steps (cycle-safe). */
export async function inlineIncludes(steps: Step[], load: WorkflowLoader, stack: string[] = []): Promise<Step[]> {
  const out: Step[] = [];
  for (const s of steps) {
    if (s.type === 'include') {
      if (stack.includes(s.workflowId)) throw new CompileError([`include cycle: ${[...stack, s.workflowId].join(' → ')}`]);
      if (stack.length > 6) throw new CompileError(['include depth cannot exceed 6 levels']);
      const wf = await load(s.workflowId);
      if (!wf) throw new CompileError([`included workflow not found: ${s.workflowId}`]);
      const def = parseWorkflowDefinition(wf.definition);
      const inner = await inlineIncludes(def.steps, load, [...stack, s.workflowId]);
      // the module's variables are prepended as a set step
      const pre: Step[] = def.variables && Object.keys(def.variables).length ? [{ type: 'set', vars: def.variables }] : [];
      out.push({ type: 'group', name: s.name ?? wf.name, probability: s.probability, steps: [...pre, ...inner] });
    } else if (s.type === 'group') {
      out.push({ ...s, steps: await inlineIncludes(s.steps, load, stack) });
    } else {
      out.push(s);
    }
  }
  return out;
}

/** Verifies that static URLs (host without templates) target allowed hosts. */
export function checkStaticHosts(steps: Step[], allowed: string[], errors: string[], prefix = ''): void {
  steps.forEach((s, i) => {
    const where = `${prefix}steps[${i}]${'name' in s && s.name ? ` (${s.name})` : ''}`;
    if (s.type === 'request' || s.type === 'page' || s.type === 'goto') {
      const host = hostOf(s.url);
      if (host && !host.includes('{{') && !hostAllowed(host, allowed)) {
        errors.push(`${where}: ${host} is not among this site's allowed hosts (${allowed.join(', ')})`);
      }
    }
    if (s.type === 'think' && s.max < s.min) errors.push(`${where}: think.max cannot be less than min`);
    if (s.type === 'group') {
      if (s.repeat && s.repeat.max < s.repeat.min) errors.push(`${where}: repeat.max cannot be less than min`);
      checkStaticHosts(s.steps, allowed, errors, `${where}.`);
    }
  });
}

export type Engine = 'http' | 'browser';

/** HTTP steps only belong in http workflows and browser steps only in browser ones (checked after includes are inlined). */
export function checkEngine(steps: Step[], engine: Engine, errors: string[], prefix = ''): void {
  const foreign: readonly string[] = engine === 'browser' ? HTTP_STEP_TYPES : BROWSER_STEP_TYPES;
  steps.forEach((s, i) => {
    const where = `${prefix}steps[${i}]${'name' in s && s.name ? ` (${s.name})` : ''}`;
    if (foreign.includes(s.type)) errors.push(`${where}: "${s.type}" steps are not allowed in ${engine === 'browser' ? 'a browser' : 'an HTTP'} workflow`);
    if (s.type === 'group') checkEngine(s.steps, engine, errors, `${where}.`);
  });
}

export function countRequests(steps: Step[]): number {
  let n = 0;
  for (const s of steps) {
    if (s.type === 'request' || s.type === 'page' || s.type === 'goto') n++;
    else if (s.type === 'group') n += countRequests(s.steps);
  }
  return n;
}

function scale(v: number, f: number) {
  return Math.max(1, Math.round(v * f));
}

/** Default stages per profile kind (same logic as the UI). */
export function defaultStages(kind: Profile['kind'], vus: number, duration: number): { duration: number; target: number }[] {
  switch (kind) {
    case 'stress':
      return [
        { duration: 60, target: scale(vus, 0.25) },
        { duration: 120, target: scale(vus, 0.25) },
        { duration: 60, target: scale(vus, 0.5) },
        { duration: 120, target: scale(vus, 0.5) },
        { duration: 60, target: vus },
        { duration: 120, target: vus },
        { duration: 60, target: 0 },
      ];
    case 'spike':
      return [
        { duration: 30, target: scale(vus, 0.1) },
        { duration: 60, target: scale(vus, 0.1) },
        { duration: 10, target: vus },
        { duration: 60, target: vus },
        { duration: 10, target: scale(vus, 0.1) },
        { duration: 60, target: scale(vus, 0.1) },
        { duration: 10, target: 0 },
      ];
    default:
      return [
        { duration: 60, target: vus },
        { duration, target: vus },
        { duration: 30, target: 0 },
      ];
  }
}

function rateSpec(rate: number): { rate: number; timeUnit: string } {
  if (Number.isInteger(rate)) return { rate, timeUnit: '1s' };
  return { rate: Math.max(1, Math.round(rate * 60)), timeUnit: '1m' };
}

export interface ScenarioInfo {
  scenario: Record<string, unknown>;
  estDurationSec: number;
  peakVus: number;
  arrival: boolean;
  /** Highest number of iterations started per second (arrival-rate profiles) */
  peakRate?: number;
}

export function buildScenario(p: Profile, gracefulStop: number, L: Pick<typeof config.limits, 'maxVus' | 'maxRate' | 'maxDurationSec'> = config.limits): ScenarioInfo {
  const errors: string[] = [];
  const gs = `${gracefulStop}s`;
  let info: ScenarioInfo;

  switch (p.kind) {
    case 'debug':
      info = {
        scenario: { executor: 'shared-iterations', vus: 1, iterations: p.iterations ?? 1, maxDuration: `${Math.min(300, L.maxDurationSec)}s` },
        estDurationSec: Math.min(30, L.maxDurationSec),
        peakVus: 1,
        arrival: false,
      };
      break;
    case 'smoke':
    case 'constant_vus':
    case 'soak': {
      const vus = p.vus ?? (p.kind === 'smoke' ? 1 : 10);
      const duration = p.duration ?? (p.kind === 'smoke' ? 60 : p.kind === 'soak' ? 3600 : 300);
      info = { scenario: { executor: 'constant-vus', vus, duration: `${duration}s`, gracefulStop: gs }, estDurationSec: duration, peakVus: vus, arrival: false };
      break;
    }
    case 'constant_rate': {
      const rate = p.rate ?? 10;
      const duration = p.duration ?? 300;
      const pre = p.preAllocatedVUs ?? Math.min(L.maxVus, Math.max(10, Math.ceil(rate * 2)));
      const max = p.maxVUs ?? Math.min(L.maxVus, Math.max(pre, Math.ceil(rate * 20)));
      info = {
        scenario: { executor: 'constant-arrival-rate', ...rateSpec(rate), duration: `${duration}s`, preAllocatedVUs: pre, maxVUs: max, gracefulStop: gs },
        estDurationSec: duration,
        peakVus: max,
        arrival: true,
        peakRate: rate,
      };
      break;
    }
    case 'ramp':
    case 'stress':
    case 'spike': {
      const vus = p.vus ?? 50;
      const stages = p.stages?.length ? p.stages : defaultStages(p.kind, vus, p.duration ?? 300);
      info = {
        scenario: {
          executor: 'ramping-vus',
          startVUs: 0,
          stages: stages.map((s) => ({ duration: `${s.duration}s`, target: s.target })),
          gracefulRampDown: gs,
          gracefulStop: gs,
        },
        estDurationSec: stages.reduce((a, s) => a + s.duration, 0),
        peakVus: Math.max(...stages.map((s) => s.target)),
        arrival: false,
      };
      break;
    }
    case 'breakpoint': {
      const maxRate = p.maxRate ?? 500;
      const startRate = p.startRate ?? 1;
      const duration = p.duration ?? 600;
      const pre = p.preAllocatedVUs ?? Math.min(L.maxVus, Math.max(20, Math.ceil(startRate * 4)));
      const max = p.maxVUs ?? L.maxVus;
      const stages = p.stages?.length
        ? p.stages.map((s) => ({ duration: `${s.duration}s`, target: s.target }))
        : [{ duration: `${duration}s`, target: maxRate }];
      info = {
        scenario: { executor: 'ramping-arrival-rate', startRate, timeUnit: '1s', preAllocatedVUs: pre, maxVUs: max, stages, gracefulStop: gs },
        estDurationSec: p.stages?.length ? p.stages.reduce((a, s) => a + s.duration, 0) : duration,
        peakVus: max,
        arrival: true,
        peakRate: Math.max(startRate, ...stages.map((s) => s.target)),
      };
      break;
    }
  }

  if (info.peakRate && info.peakRate > L.maxRate) errors.push(`rate can be at most ${L.maxRate} per second (requested: ${info.peakRate})`);
  if (info.peakVus > L.maxVus) errors.push(`VU count can be at most ${L.maxVus} (requested: ${info.peakVus})`);
  if (info.estDurationSec > L.maxDurationSec) errors.push(`duration can be at most ${L.maxDurationSec} s`);
  if (errors.length) throw new CompileError(errors);
  return info;
}

// Bound dimensions before k6 creates series, consistently across all shards.
export function compileTargets(targets: Target[], allowed: string[]) {
  if (targets.some((t) => t.marker)) {
    if (targets.length < 2 || targets.some((t) => !t.marker || targets.some((other) => other !== t && other.marker?.includes(t.marker!)))) {
      throw new CompileError(['Isolation requires at least two targets, each with a unique, non-overlapping marker']);
    }
  }
  const visible = new Set([...new Set(targets.map((t) => t.tag))].slice(0, 25));
  return targets.map((t, i) => {
    const host = new URL(t.baseUrl).hostname;
    if (!hostAllowed(host, allowed) || host !== hostOf(t.baseUrl)) throw new CompileError([t.name + ': target host is not allowed']);
    return { ...t, baseUrl: t.baseUrl.replace(/\/$/, ''), targetKey: i < 25 ? t.name : '', tagKey: visible.has(t.tag) ? t.tag : '' };
  });
}

export interface RunnerConfig {
  targets: ReturnType<typeof compileTargets>;
  debug: boolean;
  baseUrl: string;
  allowedHosts: string[];
  headers: Record<string, string>;
  variables: Record<string, string>;
  datasets: Record<string, Record<string, unknown>[]>;
  timeout: string;
  /** Rules that runner.js applies to every request; null if the site has none */
  guard: Pick<EffectiveSafety, 'safeMethodsOnly' | 'allowedWrites'> | null;
  flows: { id: string; name: string; engine: Engine; weight: number; resetSession: boolean; variables: Record<string, string>; steps: Step[] }[];
  options: Record<string, unknown>;
  meta: {
    kind: Profile['kind'];
    estDurationSec: number;
    peakVus: number;
    arrival: boolean;
    autoStop: PlanConfig['autoStop'];
    shards: number;
    /** How many of the shards run on test servers */
    testServers: number;
    /** The site's limits this run was compiled with; the worker refuses it if they have changed since */
    safety: EffectiveSafety;
    /** VUs running browser workflows (0 = none); such runs need a worker with Chromium */
    browserVus: number;
  };
}

export async function compileRun(site: SiteRow, planInput: unknown, load: WorkflowLoader): Promise<{ runner: RunnerConfig; plan: PlanConfig }> {
  const plan = parsePlanConfig(planInput);
  const errors: string[] = [];
  const allowed = siteHosts(site);
  const flows: RunnerConfig['flows'] = [];
  const safety = effectiveSafety(site);
  const bases = [site.baseUrl, ...(site.targets ?? []).map((t) => t.baseUrl)];
  if (safety.safeMethodsOnly && overridesMethod(site.headers)) errors.push('Site headers that replace the request method are not allowed on this site');

  for (const f of plan.flows) {
    if (f.weight <= 0) continue;
    const wf = await load(f.workflowId);
    if (!wf) {
      errors.push(`workflow not found: ${f.workflowId}`);
      continue;
    }
    try {
      const def = parseWorkflowDefinition(wf.definition);
      const steps = await inlineIncludes(def.steps, load, [wf.id]);
      const engine = def.engine ?? 'http';
      checkStaticHosts(steps, allowed, errors, `${wf.name}.`);
      checkEngine(steps, engine, errors, `${wf.name}.`);
      checkWrites(steps, safety, bases, errors, `${wf.name}.`);
      flows.push({ id: wf.id, name: wf.name, engine, weight: f.weight, resetSession: def.resetSession ?? true, variables: def.variables ?? {}, steps });
    } catch (e) {
      if (e instanceof CompileError) errors.push(...e.errors.map((x) => `${wf.name}: ${x}`));
      else throw e;
    }
  }
  if (!flows.length && !errors.length) errors.push('at least one workflow with weight greater than 0 is required');

  let sc: ScenarioInfo | null = null;
  try {
    sc = buildScenario(plan.profile, plan.options.gracefulStopSec ?? 10, {
      maxVus: Math.min(config.limits.maxVus, safety.maxVus ?? Infinity),
      maxRate: Math.min(config.limits.maxRate, safety.maxRate ?? Infinity),
      maxDurationSec: Math.min(config.limits.maxDurationSec, safety.maxDurationSec ?? Infinity),
    });
  } catch (e) {
    if (e instanceof CompileError) errors.push(...e.errors);
    else throw e;
  }

  // A debug run is one VU; splitting it makes no sense. Every shard needs at least one VU.
  const { runOn } = plan.options;
  const testServers = runOn?.testServers?.length ?? (runOn?.label ? (runOn.count ?? 1) : 0);
  const own = runOn && !runOn.loadlab && testServers ? 0 : plan.profile.kind === 'debug' ? 1 : (plan.options.workers ?? 1);
  const shards = own + testServers;
  if (plan.profile.kind === 'debug' && shards > 1) errors.push('a debug run is a single user and runs in one place');
  if (testServers && flows.some((f) => f.engine === 'browser')) errors.push('browser workflows only run on the workers of LoadLab itself, not on test servers');
  if (sc && shards > 1) {
    const minVus = sc.arrival ? Number((sc.scenario as { preAllocatedVUs: number }).preAllocatedVUs) : sc.peakVus;
    if (shards > minVus) errors.push(`workers (${shards}) cannot exceed the VU count (${minVus}); each worker or test server needs at least one VU`);
  }

  // Browser workflows: alone they run the plan's profile in Chromium; next to HTTP workflows they get a
  // small fixed group of browser VUs for the whole test, so the HTTP flows make the load and these measure it.
  const browserOnly = flows.length > 0 && flows.every((f) => f.engine === 'browser');
  const mixed = !browserOnly && flows.some((f) => f.engine === 'browser');
  const chromium = { browser: { type: 'chromium' } };
  let browserVus = 0;
  let browserScenario: Record<string, unknown> | null = null;
  if (sc && browserOnly) {
    browserVus = sc.peakVus;
    sc.scenario = { ...sc.scenario, exec: 'browserFlow', options: chromium };
  } else if (sc && mixed) {
    browserVus = plan.profile.kind === 'debug' ? 1 : (plan.options.browserVus ?? 1);
    browserScenario =
      plan.profile.kind === 'debug'
        ? { ...sc.scenario, exec: 'browserFlow', options: chromium }
        : {
            executor: 'constant-vus',
            vus: browserVus,
            duration: `${sc.estDurationSec}s`,
            gracefulStop: `${plan.options.gracefulStopSec ?? 10}s`,
            exec: 'browserFlow',
            options: chromium,
          };
  }
  if (browserVus && site.targets?.some((t) => t.marker)) errors.push('Isolation checks require HTTP workflows');
  if (browserVus > config.limits.maxBrowserVus) {
    errors.push(`browser VUs can be at most ${config.limits.maxBrowserVus} (requested: ${browserVus}); each one runs a Chromium page`);
  }

  if (sc && safety.maxRate) {
    if (shards > safety.maxRate) errors.push(`workers (${shards}) cannot exceed this site's limit of ${safety.maxRate} requests/s`);
    const weight = flows.reduce((a, f) => a + f.weight, 0);
    const perIteration = weight ? flows.reduce((a, f) => a + f.weight * averageRequests(f.steps), 0) / weight : 0;
    const wanted = Math.round((sc.peakRate ?? 0) * perIteration * 10) / 10;
    if (wanted > safety.maxRate) errors.push(`this plan sends about ${wanted} requests/s; this site allows ${safety.maxRate}`);
  }
  if (sc && safety.hours && sc.estDurationSec > hoursLength(safety.hours) * 60) errors.push(`this test is longer than the site's allowed hours (${safety.hours.start}-${safety.hours.end})`);
  // Chromium sends requests on its own, so neither the rate nor the method can be guaranteed
  if (browserVus && (safety.maxRate || safety.safeMethodsOnly)) errors.push('browser workflows cannot run on a site with a request rate or method limit');
  if (sc && mixed && safety.maxVus && sc.peakVus + browserVus > safety.maxVus) errors.push(`VU count can be at most ${safety.maxVus} (requested: ${sc.peakVus + browserVus})`);

  if (plan.profile.kind === 'breakpoint') {
    if (!plan.autoStop.p95Ms && !plan.autoStop.errorRate) {
      errors.push('a breakpoint test requires an auto-stop threshold (p95 ms or error rate)');
    }
    plan.autoStop.enabled = true;
  }
  if (errors.length || !sc) throw new CompileError(errors);

  const thresholds: Record<string, string[]> = {};
  const t = plan.thresholds;
  const dur: string[] = [];
  if (t.p95Ms) dur.push(`p(95)<${t.p95Ms}`);
  if (t.p99Ms) dur.push(`p(99)<${t.p99Ms}`);
  if (dur.length) thresholds.http_req_duration = dur;
  if (t.errorRate !== undefined) thresholds.http_req_failed = [`rate<${t.errorRate}`];
  if (t.checksRate !== undefined) thresholds.checks = [`rate>${t.checksRate}`];

  const options: Record<string, unknown> = {
    scenarios: browserScenario ? { main: sc.scenario, browser: browserScenario } : { main: sc.scenario },
    thresholds,
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
    insecureSkipTLSVerify: plan.options.insecureSkipTLSVerify ?? false,
    userAgent: plan.options.userAgent || 'LoadLab/1.0 (+k6)',
    noVUConnectionReuse: false,
    setupTimeout: '30s',
    teardownTimeout: '30s',
    // k6 applies this per process, before every request it sends; each worker gets an equal share
    ...(safety.maxRate ? { rps: Math.floor(safety.maxRate / shards) } : {}),
  };

  return {
    plan,
    runner: {
      debug: plan.profile.kind === 'debug',
      baseUrl: site.baseUrl.replace(/\/$/, ''),
      targets: compileTargets(site.targets ?? [], allowed),
      allowedHosts: allowed,
      headers: site.headers ?? {},
      variables: site.variables ?? {},
      datasets: site.datasets ?? {},
      timeout: `${plan.options.httpTimeoutSec ?? 30}s`,
      guard: safety.maxRate || safety.safeMethodsOnly ? { safeMethodsOnly: safety.safeMethodsOnly, allowedWrites: safety.allowedWrites } : null,
      flows,
      options,
      meta: { kind: plan.profile.kind, estDurationSec: sc.estDurationSec, peakVus: sc.peakVus, arrival: sc.arrival, autoStop: plan.autoStop, shards, testServers, browserVus, safety },
    },
  };
}
