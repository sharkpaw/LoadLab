import { z } from 'zod';
import type { Rule } from './access.js';
import { EventsBodySchema, EventsReplySchema, PairBodySchema, PairReplySchema, PollBodySchema, PollReplySchema } from '../agent/protocol.js';
import { GateSchema } from './gate.js';
import * as r from './responses.js';
import {
  NewTestServerSchema,
  PlanConfigSchema,
  PlanInputSchema,
  RotateInputSchema,
  SiteInputSchema,
  StartInputSchema,
  TestServerInputSchema,
  TokenInputSchema,
  WebhookInputSchema,
  WorkflowDefinitionSchema,
  WorkflowInputSchema,
} from './schemas.js';

export interface Endpoint extends Rule {
  /** operationId of the OpenAPI document; client generators turn it into method names, so don't rename it */
  id: string;
  summary: string;
  description?: string;
  /** Request body; a body that does not match is refused */
  body?: z.ZodType;
  /** The endpoint reports problems in its answer instead of refusing the body */
  lenient?: true;
  query?: z.ZodObject;
  response: z.ZodType;
  /** Starts a run: takes an Idempotency-Key header */
  starts?: true;
  /** Answers with Server-Sent Events */
  stream?: true;
}

const siteId = z.uuid();
const read = { scope: 'read' } as const;
const run = { scope: 'run' } as const;
const manage = { scope: 'manage' } as const;
const admin = { scope: 'admin', allSites: true } as const;

/**
 * Every REST endpoint behind authentication: the scope it needs, and its part of the OpenAPI document. A route that is
 * missing here answers 403 (test/access.test.ts fails on it), and so does a site-limited key on an `allSites` one.
 * Which records a site-limited key sees inside an endpoint is decided in services.ts.
 */
export const ENDPOINTS: Record<string, Endpoint> = {
  'GET /api/me': { ...read, id: 'getMe', summary: 'Who is calling, what the key may do and the server limits', response: r.Me },
  'GET /api/openapi.json': { ...read, id: 'getOpenApi', summary: 'This document', response: r.Anything },
  'GET /api/dsl': { ...read, id: 'getDslGuide', summary: 'Guide to the workflow language', response: z.object({ doc: z.string() }) },
  'GET /api/overview': { ...read, allSites: true, id: 'getOverview', summary: 'Numbers and recent activity for the dashboard', response: r.Anything },

  'GET /api/users': { ...admin, id: 'listUsers', summary: 'Dashboard users', response: z.array(r.UserListItem) },
  'POST /api/users': { ...admin, id: 'createUser', summary: 'Add a dashboard user', body: z.object({ name: z.string().optional(), email: z.string().min(1), password: z.string().min(10) }), response: r.User },
  'DELETE /api/users/:id': { ...admin, id: 'deleteUser', summary: 'Delete a dashboard user and sign them out', response: r.Ok },

  'GET /api/sites': { ...read, id: 'listSites', summary: 'Sites', response: z.array(r.SiteListItem) },
  'POST /api/sites': { ...manage, allSites: true, id: 'createSite', summary: 'Add a site', body: SiteInputSchema, response: r.Site },
  'GET /api/sites/:id': { ...read, id: 'getSite', summary: 'One site', response: r.Site },
  'PUT /api/sites/:id': {
    ...manage,
    id: 'updateSite',
    summary: 'Change a site and its safety limits',
    description: 'Fields that are left out stay as they are. `safety`, `targets` and other objects are replaced as a whole. Safety limits cannot change while a test runs (409).',
    body: SiteInputSchema.partial(),
    response: r.Site,
  },
  'DELETE /api/sites/:id': { ...manage, id: 'deleteSite', summary: 'Delete a site with its plans and runs', response: r.Ok },
  'GET /api/sites/:id/benchmark': { ...read, id: 'getSiteBenchmark', summary: 'Finished runs, baseline and best values of a site', response: r.Benchmark },
  // sends a request to the site
  'POST /api/sites/:id/probe': { ...run, id: 'probeSite', summary: 'Fetch one page of the site and describe it', body: z.object({ path: z.string().optional().describe('Path or full address on an allowed host; default /') }), response: r.Anything },

  'GET /api/workflows': {
    ...read,
    id: 'listWorkflows',
    summary: 'Workflows',
    query: z.object({ siteId: siteId.optional().describe('Workflows of this site and shared modules'), status: z.enum(['draft', 'active', 'archived']).optional().describe('Default: all but archived') }),
    response: z.array(r.Workflow),
  },
  'POST /api/workflows': { ...manage, id: 'createWorkflow', summary: 'Create a workflow', body: WorkflowInputSchema, response: r.Workflow },
  'POST /api/workflows/validate': { ...read, id: 'validateWorkflow', summary: 'Check a definition without saving it', body: z.object({ definition: WorkflowDefinitionSchema, siteId: siteId.nullable().optional() }), lenient: true, response: r.WorkflowCheck },
  'POST /api/workflows/import-har': {
    ...manage,
    id: 'importHar',
    summary: 'Create a draft workflow from a browser recording (HAR)',
    body: z.object({ har: z.union([z.string(), z.record(z.string(), z.unknown())]), siteId, name: z.string().optional(), includeAssets: z.boolean().optional() }),
    response: z.looseObject({ workflow: r.Workflow, stats: r.Anything }),
  },
  'GET /api/workflows/:id': { ...read, id: 'getWorkflow', summary: 'One workflow', response: r.Workflow },
  'PUT /api/workflows/:id': { ...manage, id: 'updateWorkflow', summary: 'Change a workflow; a new definition becomes a new version', body: WorkflowInputSchema.partial(), response: r.Workflow },
  'DELETE /api/workflows/:id': { ...manage, id: 'deleteWorkflow', summary: 'Delete a workflow, or archive it if a plan uses it', response: r.Ok },
  'POST /api/workflows/:id/duplicate': { ...manage, id: 'duplicateWorkflow', summary: 'Copy a workflow as a draft', body: z.object({ name: z.string().optional() }), response: r.Workflow },
  'GET /api/workflows/:id/versions': { ...read, id: 'listWorkflowVersions', summary: 'Saved versions, newest first', response: z.array(r.WorkflowVersion) },
  'POST /api/workflows/:id/debug': {
    ...run,
    id: 'debugWorkflow',
    summary: 'Run a workflow once with one user and record every step',
    body: StartInputSchema.extend({ siteId, iterations: z.number().int().min(1).max(5).optional() }),
    starts: true,
    response: r.StartedRun,
  },

  'GET /api/plans': { ...read, id: 'listPlans', summary: 'Test plans', query: z.object({ siteId: siteId.optional(), status: z.enum(['draft', 'ready']).optional() }), response: z.array(r.Plan) },
  'POST /api/plans': { ...manage, id: 'createPlan', summary: 'Create a test plan', body: PlanInputSchema, response: r.Plan },
  'POST /api/plans/preview': { ...read, id: 'previewPlan', summary: 'Compile a plan without saving it: duration, users and errors', body: z.object({ siteId, config: PlanConfigSchema }), lenient: true, response: r.PlanPreview },
  'GET /api/plans/:id': { ...read, id: 'getPlan', summary: 'One test plan', response: r.Plan },
  'PUT /api/plans/:id': { ...manage, id: 'updatePlan', summary: 'Change a test plan', description: 'Fields that are left out stay as they are; `config` is replaced as a whole.', body: PlanInputSchema.partial(), response: r.Plan },
  'DELETE /api/plans/:id': { ...manage, id: 'deletePlan', summary: 'Delete a test plan; its runs stay', response: r.Ok },
  'POST /api/plans/:id/start': {
    ...run,
    id: 'startPlan',
    summary: 'Start a test',
    description: 'Answers 400 if the plan breaks a limit of the server or the site, and 409 outside the allowed hours of the site or without enough workers.',
    body: StartInputSchema,
    starts: true,
    response: r.StartedRun,
  },

  'GET /api/runs': {
    ...read,
    id: 'listRuns',
    summary: 'Runs, newest first',
    query: z.object({
      siteId: siteId.optional(),
      planId: z.uuid().optional(),
      status: z.enum([...r.RUN_STATUS.options, 'active']).optional().describe('active = queued, starting, running or stopping'),
      externalRef: z.string().optional(),
      limit: z.coerce.number().int().min(1).optional().describe('Default 100, at most 500'),
    }),
    response: z.array(r.RunListItem),
  },
  'GET /api/runs/compare': { ...read, id: 'compareRuns', summary: 'Two runs side by side with the difference in percent', query: z.object({ a: z.uuid().describe('Before'), b: z.uuid().describe('After') }), response: r.Comparison },
  'GET /api/runs/:id': { ...read, id: 'getRun', summary: 'One run with its results', response: r.Run },
  'GET /api/runs/:id/metrics': { ...read, id: 'getRunMetrics', summary: 'Values per second', response: z.array(r.Metric) },
  'GET /api/runs/:id/live': { ...read, id: 'watchRun', summary: 'Live values and status changes', description: 'Each event is a JSON object with `type` (metric, steps, status, log, …) and `data`.', stream: true, response: z.string() },
  'POST /api/runs/:id/gate': { ...read, id: 'checkRegression', summary: 'Compare a completed run with the baseline of its site', body: GateSchema, response: r.Gate },
  'POST /api/runs/:id/stop': { ...run, id: 'stopRun', summary: 'Stop a run or take it out of the queue', body: z.object({ force: z.boolean().optional().describe('End k6 at once, without its summary') }), response: r.Ok },
  'POST /api/runs/:id/rerun': { ...run, id: 'rerun', summary: 'Start the same test again', body: StartInputSchema, starts: true, response: r.StartedRun },
  // moves the reference that the regression gate compares with
  'POST /api/runs/:id/baseline': { ...manage, id: 'setBaseline', summary: 'Mark a run as the baseline of its site, or remove the mark', body: z.object({ value: z.boolean().optional().describe('Default true') }), response: r.Ok },
  'DELETE /api/runs/:id': { ...manage, id: 'deleteRun', summary: 'Delete a finished run', response: r.Ok },

  // addresses can contain a token of the receiver
  'GET /api/webhooks': { ...manage, id: 'listWebhooks', summary: 'Webhooks', response: z.array(r.Webhook) },
  'POST /api/webhooks': { ...manage, id: 'createWebhook', summary: 'Add a webhook', body: WebhookInputSchema, response: r.NewWebhook },
  'GET /api/webhooks/:id': { ...manage, id: 'getWebhook', summary: 'One webhook', response: r.Webhook },
  'PUT /api/webhooks/:id': { ...manage, id: 'updateWebhook', summary: 'Change a webhook or turn it off', body: WebhookInputSchema.partial(), response: r.Webhook },
  'DELETE /api/webhooks/:id': { ...manage, id: 'deleteWebhook', summary: 'Delete a webhook', response: r.Ok },
  'POST /api/webhooks/:id/secret': { ...manage, id: 'rotateWebhookSecret', summary: 'Create a new signing secret; the old one stops being used', response: r.NewWebhook },
  'POST /api/webhooks/:id/test': { ...manage, id: 'testWebhook', summary: 'Send a "ping"', response: r.Delivery },
  'GET /api/webhooks/:id/deliveries': { ...manage, id: 'listDeliveries', summary: 'The last 50 deliveries', response: z.array(r.Delivery) },

  'GET /api/test-servers': { ...read, id: 'listTestServers', summary: 'Test servers: computers and other servers that run tests', response: z.array(r.TestServer) },
  // a test server receives the headers, variables and datasets of the sites it tests
  'POST /api/test-servers': {
    ...admin,
    id: 'createTestServer',
    summary: 'Add a test server',
    description: 'Answers with a one-time pairing code that is valid for 10 minutes, or with the permanent key if `issueKey` is set.',
    body: NewTestServerSchema,
    response: r.NewTestServer,
  },
  'GET /api/test-servers/:id': { ...read, id: 'getTestServer', summary: 'One test server', response: r.TestServer },
  'PUT /api/test-servers/:id': { ...admin, id: 'updateTestServer', summary: 'Change name, location or labels', body: TestServerInputSchema.omit({ kind: true }).partial(), response: r.TestServer },
  'POST /api/test-servers/:id/pairing': { ...admin, id: 'pairTestServer', summary: 'New pairing code for a test server that lost its key; the old key works until the code is used', response: r.NewTestServer },
  'DELETE /api/test-servers/:id': { ...admin, id: 'deleteTestServer', summary: 'Revoke the key of a test server and remove it; a test that runs there ends', response: r.Ok },

  'GET /api/system': { ...read, allSites: true, id: 'getSystemStatus', summary: 'Workers, database, Redis and disk', response: r.Anything },
  'POST /api/system/cleanup': {
    ...admin,
    id: 'cleanup',
    summary: 'Delete old data',
    body: z.object({ olderThanDays: z.number().min(0).optional().describe('Default 30'), mode: z.enum(['metrics', 'runs']).optional().describe('metrics (default) keeps the summaries of the runs') }),
    response: r.Ok.extend({ deleted: z.number() }),
  },
  'GET /api/settings': { ...read, allSites: true, id: 'getSettings', summary: 'How long data is kept', response: r.Settings },
  'PUT /api/settings': { ...admin, id: 'updateSettings', summary: 'Change how long data is kept', body: z.object({ metricsRetentionDays: z.number().int().min(0).max(3650), runsRetentionDays: z.number().int().min(0).max(3650) }).partial(), response: r.Settings },

  'GET /api/tokens': { ...admin, id: 'listApiKeys', summary: 'API keys', response: z.array(r.ApiKey) },
  'POST /api/tokens': { ...admin, id: 'createApiKey', summary: 'Create an API key', body: TokenInputSchema, response: r.NewApiKey },
  'POST /api/tokens/:id/rotate': { ...admin, id: 'rotateApiKey', summary: 'Replace the secret of an API key', body: RotateInputSchema, response: r.NewApiKey },
  'DELETE /api/tokens/:id': { ...admin, id: 'deleteApiKey', summary: 'Revoke an API key', response: r.Ok },
};

/** Endpoints that answer without a key. They are listed for the OpenAPI document only. */
export const OPEN_ENDPOINTS: Record<string, Omit<Endpoint, 'scope'>> = {
  'GET /api/health': { id: 'getHealth', summary: 'The process answers', response: r.Ok },
  'GET /api/ready': { id: 'getReadiness', summary: 'Requests can be served; 503 while Postgres or Redis is away', response: r.Ready },
};

/**
 * What test servers call. They send their own key instead of an API key, and it is good for nothing else; only pairing
 * works without one. See lib/gateway.ts.
 */
export const AGENT_ENDPOINTS: Record<string, Omit<Endpoint, 'scope'> & { open?: true }> = {
  'POST /api/agent/pair': { id: 'agentPair', summary: 'Swap a one-time pairing code for a key', body: PairBodySchema, response: PairReplySchema, open: true },
  'POST /api/agent/poll': { id: 'agentPoll', summary: 'Report the state of the machine and ask for work; waits up to 20 s for it', body: PollBodySchema, response: PollReplySchema },
  'POST /api/agent/runs/:id/events': {
    id: 'agentEvents',
    summary: 'Send measurements and ask whether the test starts or stops',
    description: 'A request can be repeated with the same `seq` when its answer was lost. 410: the run is over.',
    body: EventsBodySchema,
    response: EventsReplySchema,
  },
};

/** The same rules for MCP tools; a client only sees the tools its key may call. */
export const MCP_TOOLS: Record<string, Rule> = {
  get_guide: { scope: 'read' },
  list_sites: { scope: 'read' },
  get_site: { scope: 'read' },
  create_site: { scope: 'manage', allSites: true },
  probe_page: { scope: 'run' },
  list_workflows: { scope: 'read' },
  get_workflow: { scope: 'read' },
  validate_workflow: { scope: 'read' },
  create_workflow_draft: { scope: 'manage' },
  update_workflow_draft: { scope: 'manage' },
  duplicate_workflow: { scope: 'manage' },
  debug_workflow: { scope: 'run' },
  list_test_plans: { scope: 'read' },
  get_test_plan: { scope: 'read' },
  preview_test_plan: { scope: 'read' },
  create_test_plan_draft: { scope: 'manage' },
  update_test_plan_draft: { scope: 'manage' },
  start_test_plan: { scope: 'run' },
  list_runs: { scope: 'read' },
  get_run_results: { scope: 'read' },
  get_run_timeseries: { scope: 'read' },
  stop_run: { scope: 'run' },
  regression_gate: { scope: 'read' },
  compare_runs: { scope: 'read' },
  get_site_benchmark: { scope: 'read' },
  get_system_status: { scope: 'read', allSites: true },
  list_test_servers: { scope: 'read' },
};
