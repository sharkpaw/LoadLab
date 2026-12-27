import { z } from 'zod';
import { SCOPES } from './access.js';
import { PlanConfigSchema, SafetySchema, TargetSchema, TEST_SERVER_KINDS, WEBHOOK_EVENTS, WorkflowDefinitionSchema } from './schemas.js';

// What the REST API answers, for the OpenAPI document. test/e2e/openapi.ts compares these with real answers.
// Objects are open: new fields can appear at any time.

const id = z.uuid();
const time = z.iso.datetime();
const nullable = <T extends z.ZodType>(s: T) => s.nullable();
const num = z.number();
const strings = z.record(z.string(), z.string());

export const Ok = z.looseObject({ ok: z.boolean() });

export const Access = z.looseObject({ id: z.string(), name: z.string(), scope: z.enum(SCOPES), siteIds: nullable(z.array(id)) });
export const ServerLimits = z.looseObject({ maxVus: num, maxRate: num, maxDurationSec: num, maxBrowserVus: num });
export const Me = z.looseObject({
  access: Access,
  user: z.looseObject({ id: z.string(), email: z.string(), name: z.string() }),
  publicUrl: z.string(),
  mcpAllowRun: z.boolean(),
  mcpOAuth: z.boolean(),
  limits: ServerLimits,
});
export const User = z.looseObject({ id: z.string(), name: z.string(), email: z.string() });
export const UserListItem = User.extend({ twoFactorEnabled: nullable(z.boolean()), createdAt: time, lastSeenAt: nullable(z.string()) });

export const Site = z.looseObject({
  id,
  name: z.string(),
  baseUrl: z.string(),
  description: z.string(),
  allowedHosts: z.array(z.string()),
  headers: strings.describe('Values are "***" for keys below the "manage" scope'),
  variables: strings.describe('Values are "***" for keys below the "manage" scope'),
  datasets: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))).describe('Without rows for keys below the "manage" scope'),
  probeUrl: nullable(z.string()),
  targets: z.array(TargetSchema),
  production: z.boolean(),
  safety: SafetySchema.describe('Limits that were set explicitly'),
  limits: SafetySchema.describe('Limits in effect, defaults included'),
  createdAt: time,
  updatedAt: time,
});
export const SiteListItem = Site.extend({ workflowCount: num, runCount: num, lastRunAt: nullable(z.string()) });

export const Workflow = z.looseObject({
  id,
  siteId: nullable(id).describe('null = shared module'),
  siteName: nullable(z.string()),
  name: z.string(),
  description: z.string(),
  status: z.enum(['draft', 'active', 'archived']),
  definition: WorkflowDefinitionSchema,
  tags: z.array(z.string()),
  source: z.string(),
  version: num,
  createdAt: time,
  updatedAt: time,
});
export const WorkflowVersion = z.looseObject({ version: num, source: z.string(), createdAt: time, definition: WorkflowDefinitionSchema });
export const WorkflowCheck = z.looseObject({ ok: z.boolean(), errors: z.array(z.string()), warnings: z.array(z.string()), requestCount: num, resolvedSteps: z.array(z.unknown()) });

export const Plan = z.looseObject({
  id,
  siteId: id,
  siteName: z.string(),
  name: z.string(),
  status: z.enum(['draft', 'ready']),
  config: PlanConfigSchema,
  notes: z.string(),
  source: z.string(),
  schedule: nullable(z.string()),
  lastScheduledAt: nullable(time),
  scheduleError: nullable(z.string()).describe('Why the last scheduled start was refused'),
  lastRun: nullable(z.looseObject({ id, status: z.string() })),
  createdAt: time,
  updatedAt: time,
});
export const PlanPreview = z.looseObject({ ok: z.boolean(), errors: z.array(z.string()) });

export const RUN_STATUS = z.enum(['queued', 'starting', 'running', 'stopping', 'completed', 'stopped', 'failed', 'canceled']);
export const StartedRun = z.looseObject({
  id,
  name: z.string(),
  kind: z.string(),
  status: RUN_STATUS,
  createdAt: time,
  externalRef: nullable(z.string()),
  url: z.string().describe('Dashboard address of the run'),
  replayed: z.boolean().describe('true if this Idempotency-Key had already started the run'),
});
const run = {
  id,
  planId: nullable(id),
  siteId: id,
  siteName: z.string(),
  name: z.string(),
  kind: z.string(),
  status: RUN_STATUS,
  trigger: z.string(),
  externalRef: nullable(z.string()),
  workerId: nullable(z.string()),
  shards: num.describe('Machines the run is split across'),
  testServerCount: num.describe('How many of them are test servers'),
  testServerIds: z.array(id),
  testServerLabel: nullable(z.string()),
  thresholdsPassed: nullable(z.boolean()),
  stopReason: nullable(z.string()),
  error: nullable(z.string()),
  isBaseline: z.boolean(),
  createdAt: time,
  startedAt: nullable(time),
  finishedAt: nullable(time),
  capacity: nullable(z.record(z.string(), z.unknown())).describe('Result of a breakpoint test'),
};
export const RunListItem = z.looseObject({ ...run, brief: z.looseObject({ requests: nullable(num), errorRate: nullable(num), p95: nullable(num), rpsAvg: nullable(num), maxVus: nullable(num) }) });
export const RunSummary = z.looseObject({
  requests: num,
  errorRate: num.describe('0-1'),
  rpsAvg: num,
  rpsPeak: num,
  maxVus: num,
  durationSec: num,
  latency: nullable(z.looseObject({ avg: nullable(num), p50: nullable(num), p90: nullable(num), p95: nullable(num), p99: nullable(num), max: nullable(num) })).describe('Milliseconds'),
  steps: z.array(z.looseObject({ flow: z.string(), step: z.string(), count: num })),
  thresholds: z.array(z.looseObject({ metric: z.string(), expr: z.string(), ok: z.boolean() })),
  warnings: z.array(z.string()),
  origin: z.array(z.looseObject({ kind: z.enum(['loadlab', ...TEST_SERVER_KINDS]), id: nullable(id), name: z.string(), location: z.string() })).optional().describe('Where the load came from'),
  network: nullable(z.looseObject({ connectMs: nullable(num) })).optional().describe('Median time to open a connection from there to the site'),
  isolation: z.looseObject({ target: z.string(), foreign: z.string(), flow: z.string(), step: z.string(), method: z.string() }).optional().describe('Data of another target was seen'),
});
export const Run = z.looseObject({ ...run, summary: nullable(RunSummary), logs: nullable(z.string()), plan: z.record(z.string(), z.unknown()), flows: z.array(z.looseObject({ name: z.string(), weight: num, workflowId: z.string() })) });
export const Metric = z.looseObject({
  t: num.describe('Seconds since the start'),
  ts: time,
  vus: num,
  rps: num,
  iters: num,
  err_rate: num,
  p50: nullable(num),
  p90: nullable(num),
  p95: nullable(num),
  p99: nullable(num),
  max: nullable(num),
  resource: nullable(z.looseObject({ cpuCores: num.optional(), memoryBytes: num.optional(), diskBytes: num.optional(), pgConnections: num.optional() })),
});
export const Gate = z.looseObject({
  id,
  baselineId: id,
  passed: z.boolean(),
  checks: z.array(z.looseObject({ key: z.string(), reference: num.optional(), current: num.optional(), limit: num, delta: nullable(num), missing: z.boolean(), passed: z.boolean() })),
});
export const Comparison = z.looseObject({ a: z.looseObject({ id }), b: z.looseObject({ id }), deltaPct: z.record(z.string(), nullable(num)), warnings: z.array(z.string()).describe('Reasons not to trust the difference') });
export const Benchmark = z.looseObject({
  site: Site,
  runs: z.array(z.looseObject({ id, name: z.string(), kind: z.string(), createdAt: time, rpsAvg: nullable(num), errorRate: nullable(num) })),
  baseline: nullable(z.looseObject({ id })),
  best: z.looseObject({ p95: nullable(num), rpsPeak: num, capacityRps: nullable(num) }),
});

export const ApiKey = z.looseObject({
  id,
  name: z.string(),
  prefix: z.string(),
  scope: z.enum(SCOPES),
  siteIds: nullable(z.array(id)),
  expiresAt: nullable(time),
  previousExpiresAt: nullable(time).describe('Until when the replaced secret works'),
  createdAt: time,
  lastUsedAt: nullable(time),
});
export const NewApiKey = ApiKey.extend({ token: z.string().describe('Shown only in this answer') });

export const Webhook = z.looseObject({
  id,
  name: z.string(),
  url: z.string(),
  events: z.array(z.enum(WEBHOOK_EVENTS)),
  siteId: nullable(id),
  enabled: z.boolean(),
  createdAt: time,
  updatedAt: time,
});
export const NewWebhook = Webhook.extend({ secret: z.string().describe('Signing secret, shown only in this answer') });
export const Delivery = z.looseObject({
  id,
  webhookId: id,
  runId: nullable(id),
  event: z.enum([...WEBHOOK_EVENTS, 'ping']),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum(['pending', 'delivered', 'failed']),
  attempts: num,
  nextAttemptAt: time,
  responseStatus: nullable(num),
  error: nullable(z.string()),
  createdAt: time,
  finishedAt: nullable(time),
});

export const TestServer = z.looseObject({
  id,
  name: z.string(),
  kind: z.enum(TEST_SERVER_KINDS),
  location: z.string(),
  labels: z.array(z.string()),
  status: z.enum(['waiting', 'offline', 'outdated', 'busy', 'paused', 'idle']).describe('waiting = not connected yet; outdated = has other k6 scripts than this LoadLab'),
  online: z.boolean(),
  pairingExpiresAt: nullable(time),
  version: nullable(z.string()),
  platform: nullable(z.string()),
  cores: nullable(num).describe('Cores that tests may use'),
  cpuPct: nullable(num).describe('How busy the whole machine is'),
  memTotal: nullable(num),
  memUsed: nullable(num),
  maxVus: nullable(num).describe('The most users it can generate'),
  latencyMs: nullable(num),
  hosts: z.array(z.looseObject({ host: z.string(), private: z.boolean() })).describe('Hosts its owner lets tests reach; empty for site-limited keys'),
  run: nullable(z.looseObject({ id, name: z.string() })),
  lastSeenAt: nullable(time),
  createdAt: time,
});
export const NewTestServer = TestServer.extend({
  code: nullable(z.string()).describe('One-time pairing code'),
  key: nullable(z.string()).describe('Permanent key, shown only in this answer'),
  publicUrl: z.string().describe('Address the test server connects to'),
  image: z.string().describe('Container image of a test server with the version of this LoadLab'),
});

export const Settings = z.looseObject({ metricsRetentionDays: num, runsRetentionDays: num });
export const Ready = z.looseObject({ ok: z.boolean(), postgres: z.boolean(), redis: z.boolean() });
export const ApiError = z.looseObject({ error: z.string(), details: z.unknown().optional() });
/** Answers that are meant for the dashboard and may change */
export const Anything = z.record(z.string(), z.unknown());
