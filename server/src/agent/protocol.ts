import crypto from 'node:crypto';
import { z } from 'zod';
import type { RunnerConfig } from '../lib/compiler.js';
import { SafetySchema, StepSchema, TargetSchema } from '../lib/schemas.js';
import type { ShardMsg } from '../worker/shard.js';

// What LoadLab and a test server say to each other. Both sides check every message: LoadLab does not trust the machine,
// and the machine only accepts a compiled test that LoadLab has signed.

/** Raise it when old and new versions cannot work together. */
export const PROTOCOL = 1;

/** The connection may be gone for this long; after that the test server ends the test on its own. */
export const OFFLINE_SEC = 60;
/** LoadLab gives up a little later, so the test server had the chance to come back with its last results. */
export const LOST_SEC = OFFLINE_SEC + 15;
/** An idle test server asks for work; LoadLab holds the request for up to this long. */
export const POLL_SEC = 20;
/** Reason when the owner of the machine ends a test */
export const OWNER_STOPPED = 'Stopped on the computer that ran it';
/** Without any request for this long a test server counts as offline. */
export const ONLINE_SEC = 45;

// --- keys ---------------------------------------------------------------------------------------------------------

/**
 * lla_<id>.<secret>.<public key of LoadLab>. The last part stays on the machine: with it, it recognizes tests signed by
 * the LoadLab it was paired with.
 */
export function parseKey(key: string) {
  const m = /^lla_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(key.trim());
  return m && { id: m[1], bearer: `lla_${m[1]}.${m[2]}`, publicKey: m[3] };
}

const publicKeyObject = (x: string) => crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
export const signJob = (payload: string, privateKeyPem: string) => crypto.sign(null, Buffer.from(payload), privateKeyPem).toString('base64');
export function isSignedBy(payload: string, signature: string, publicKey: string): boolean {
  try {
    return crypto.verify(null, Buffer.from(payload), publicKeyObject(publicKey), Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

/** Identifies the k6 scripts. Both sides must have the same ones, or a safety limit could mean something else there. */
export const scriptsHash = (runner: string, safety: string) => crypto.createHash('sha256').update(`${runner}\0${safety}`).digest('hex');

// --- test server → LoadLab ----------------------------------------------------------------------------------------

/** Longer text is cut, not refused: it must not cost the whole message. */
const text = (max: number) => z.string().transform((s) => s.slice(0, max));
const count = z.number().min(0).max(1e15);
const value = z.number().min(0).max(1e12);

const HostSchema = z.string().max(255).regex(/^(\*|(\*\.)?[a-z0-9_.-]+|\[[0-9a-f:.]+\])$/);
/** A host the owner of the machine lets tests reach. `*` means every public address. */
export const ApprovedHostSchema = z.strictObject({ host: HostSchema, private: z.boolean() });
export type ApprovedHost = z.infer<typeof ApprovedHostSchema>;

export const ReportSchema = z.strictObject({
  protocol: z.number().int(),
  version: text(40),
  scripts: text(64),
  k6Version: text(120),
  platform: text(80),
  /** Cores tests may use, and cores the machine has */
  cores: z.number().min(0).max(4096),
  totalCores: z.number().min(0).max(4096),
  cpuPct: z.number().min(0).max(100).nullable(),
  memTotal: count,
  memUsed: count,
  maxVus: z.number().int().min(0).max(1_000_000),
  paused: z.boolean(),
  hosts: z.array(ApprovedHostSchema).max(500),
  /** Round trip to LoadLab */
  latencyMs: value.nullable(),
});
export type Report = z.infer<typeof ReportSchema>;

const id = z.uuid();
/** Random per start of the program; a machine that restarted during a test has lost it */
const instance = z.string().min(8).max(64);

export const PairBodySchema = z.strictObject({ code: z.string().max(64), report: ReportSchema.partial().optional() });
export const PairReplySchema = z.object({ key: z.string(), name: z.string() });

export const PollBodySchema = z.strictObject({
  instance,
  report: ReportSchema,
  /** The run it works on */
  busy: id.nullable(),
  /** Hold the answer until there is work */
  wait: z.boolean(),
  nonce: z.string().min(16).max(64),
});

const HistoSchema = z.strictObject({ b: z.array(z.tuple([z.number().int().min(0).max(5000), count])).max(5000), n: count, sum: value.max(1e18), min: value, max: value });
const Counts = z.array(z.tuple([text(500), count])).max(2000);
const StepsSchema = z.array(z.strictObject({ dimension: z.enum(['target', 'tag']).optional(), flow: text(300), step: text(300), h: HistoSchema, fails: count })).max(5000);
const StateSchema = z.strictObject({
  total: HistoSchema,
  reqs: count, fails: count, iters: count, dropped: count, bytesIn: count, bytesOut: count, maxVus: count,
  steps: StepsSchema,
  flows: z.array(z.strictObject({ name: text(300), completed: count, aborted: count, h: HistoSchema })).max(500),
  statuses: Counts,
  errorCodes: Counts,
  checks: z.array(z.tuple([text(500), z.strictObject({ pass: count, fail: count })])).max(5000),
  abortSteps: Counts,
  blocked: Counts,
  connect: HistoSchema.optional(),
});
const SliceSchema = z.strictObject({
  t: z.number().int().min(0).max(200_000),
  ts: z.number(),
  reqs: count, fails: count, iters: count, bytesIn: count, bytesOut: count, dropped: count, checksFail: count,
  vus: count.nullable(),
  h: HistoSchema,
});
const IsolationSchema = z.strictObject({ target: text(200), foreign: text(200), flow: text(300), step: text(300), method: text(20), vu: count, iteration: count });
const nullableValue = value.nullable();
const ResultSchema = z.strictObject({
  isolation: IsolationSchema.optional(),
  exitCode: z.number().int().nullable(),
  failed: z.boolean(),
  error: text(5000).nullable(),
  requests: count,
  thresholds: z.array(z.strictObject({ metric: text(200), expr: text(200), ok: z.boolean() })).max(100),
  iteration: z.strictObject({ avg: value, p95: value, count }).nullable(),
  generator: z
    .strictObject({ maxCpuPct: nullableValue, avgCpuPct: nullableValue, maxRssBytes: count, cores: z.number().min(0).max(4096), saturated: z.boolean(), machineCpuPct: nullableValue })
    .nullable(),
  warnings: z.array(text(1000)).max(20),
  logs: z.array(text(2100)).max(100),
  state: StateSchema,
});

/** The machine does not say which share it is; the gateway knows that. */
export const AgentMsgSchema = z.discriminatedUnion('k', [
  z.strictObject({ k: z.literal('ready') }),
  z.strictObject({ k: z.literal('slices'), cpu: nullableValue, slices: z.array(SliceSchema).max(300) }),
  z.strictObject({ k: z.literal('state'), state: StateSchema }),
  z.strictObject({ k: z.literal('log'), line: text(2100) }),
  z.strictObject({ k: z.literal('debug'), entry: z.record(z.string(), z.unknown()) }),
  z.strictObject({ k: z.literal('isolation'), event: IsolationSchema }),
  z.strictObject({ k: z.literal('final'), result: ResultSchema }),
]);
export type AgentMsg = z.infer<typeof AgentMsgSchema>;

/** `seq` counts up by one per request; repeating one after a lost answer adds nothing twice. */
export const EventsBodySchema = z.strictObject({ instance, seq: z.number().int().min(1), messages: z.array(AgentMsgSchema).max(200) });

/** A batch as the lead worker finds it in its inbox. `gone`: the test server cannot continue. */
export type AgentBatch = { k: 'batch'; i: number; seq: number; msgs: AgentMsg[] } | { k: 'gone'; i: number; reason: string };
export type InboxMsg = ShardMsg | AgentBatch;

// --- LoadLab → test server ----------------------------------------------------------------------------------------

export const EventsReplySchema = z.object({
  stop: z.enum(['stop', 'kill']).nullable(),
  /** Milliseconds until the test starts, once every machine is ready */
  goIn: z.number().nullable(),
});

const duration = z.string().regex(/^\d+(\.\d+)?(ms|s|m|h)$/);
const vus = z.number().int().min(0).max(1_000_000);
const rate = z.number().min(0).max(1_000_000);
const ScenarioSchema = z.strictObject({
  executor: z.enum(['shared-iterations', 'constant-vus', 'ramping-vus', 'constant-arrival-rate', 'ramping-arrival-rate']),
  vus: vus.optional(),
  startVUs: vus.optional(),
  preAllocatedVUs: vus.optional(),
  maxVUs: vus.optional(),
  iterations: vus.optional(),
  rate: rate.optional(),
  startRate: rate.optional(),
  timeUnit: duration.optional(),
  duration: duration.optional(),
  maxDuration: duration.optional(),
  stages: z.array(z.strictObject({ duration, target: rate })).max(1000).optional(),
  gracefulStop: duration.optional(),
  gracefulRampDown: duration.optional(),
});
/** The k6 options a test may set. Anything else (DNS overrides, client certificates, extensions …) is refused. */
const OptionsSchema = z.strictObject({
  scenarios: z.strictObject({ main: ScenarioSchema }),
  thresholds: z.partialRecord(z.enum(['http_req_duration', 'http_req_failed', 'checks']), z.array(text(100))),
  summaryTrendStats: z.array(text(20)),
  insecureSkipTLSVerify: z.boolean(),
  userAgent: text(500),
  noVUConnectionReuse: z.boolean(),
  setupTimeout: duration,
  teardownTimeout: duration,
  rps: z.number().int().min(1).optional(),
});
const strings = z.record(z.string(), z.string());
const ConfigSchema = z.strictObject({
  targets: z.array(TargetSchema.extend({ targetKey: z.string(), tagKey: z.string() })),
  debug: z.boolean(),
  baseUrl: z.url({ protocol: /^https?$/ }),
  allowedHosts: z.array(text(255)).min(1).max(2100),
  headers: strings,
  variables: strings,
  datasets: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
  timeout: duration,
  guard: z.strictObject({ safeMethodsOnly: z.boolean(), allowedWrites: z.array(z.strictObject({ method: z.string(), path: z.string() })) }).nullable(),
  flows: z.array(z.strictObject({ id, name: z.string(), engine: z.literal('http'), weight: z.number(), resetSession: z.boolean(), variables: strings, steps: z.array(StepSchema) })).min(1),
  options: OptionsSchema,
  meta: z.strictObject({
    kind: z.string(),
    estDurationSec: z.number().min(1),
    peakVus: vus,
    arrival: z.boolean(),
    autoStop: z.looseObject({}),
    shards: z.number().int().min(1).max(64),
    testServers: z.number().int(),
    safety: SafetySchema.required(),
    browserVus: z.literal(0),
  }),
});

export const JobSchema = z.strictObject({
  protocol: z.literal(PROTOCOL),
  /** For this machine and for this request only, so a recorded job cannot be used again */
  testServerId: id,
  nonce: z.string(),
  scripts: z.string(),
  runId: id,
  name: z.string(),
  siteName: z.string(),
  shard: z.number().int().min(0).max(63),
  shards: z.number().int().min(1).max(64),
  config: ConfigSchema,
});
export type Job = Omit<z.infer<typeof JobSchema>, 'config'> & { config: RunnerConfig };

export const PollReplySchema = z.object({
  name: z.string(),
  job: z.object({ payload: z.string(), signature: z.string() }).nullable(),
  /** Hosts a test wanted to reach that the owner has not approved */
  wanted: z.array(z.object({ host: z.string(), site: z.string() })),
});
