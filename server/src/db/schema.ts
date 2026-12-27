// LoadLab database schema — single source of truth.
// After changes: bun run db:generate  (generates SQL under migrations/; applied automatically on startup)
// Column names become snake_case automatically via drizzle `casing: 'snake_case'`.
import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, index, integer, jsonb, pgTable, primaryKey, real, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Reading } from '../worker/probe.js';
import type { RunnerConfig } from '../lib/compiler.js';
import type { Report } from '../agent/protocol.js';
import { TEST_SERVER_KINDS, type PlanConfig, type Safety, type Target, type WebhookEvent, type WorkflowDefinition } from '../lib/schemas.js';
import { SCOPES } from '../lib/access.js';

const createdAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

export const sites = pgTable('sites', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  baseUrl: text().notNull(),
  description: text().notNull().default(''),
  allowedHosts: text().array().notNull().default(sql`'{}'::text[]`),
  headers: jsonb().$type<Record<string, string>>().notNull().default({}),
  variables: jsonb().$type<Record<string, string>>().notNull().default({}),
  probeUrl: text(),
  targets: jsonb().$type<Target[]>().notNull().default([]),
  datasets: jsonb().$type<Record<string, Record<string, unknown>[]>>().notNull().default({}),
  /** A live system: gets the safety defaults */
  production: boolean().notNull().default(false),
  /** Only the limits that were set explicitly; see effectiveSafety() */
  safety: jsonb().$type<Safety>().notNull().default({}),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const workflows = pgTable(
  'workflows',
  {
    id: uuid().primaryKey().defaultRandom(),
    siteId: uuid().references(() => sites.id, { onDelete: 'set null' }),
    name: text().notNull(),
    description: text().notNull().default(''),
    status: text({ enum: ['draft', 'active', 'archived'] }).notNull().default('draft'),
    definition: jsonb().$type<WorkflowDefinition>().notNull(),
    tags: text().array().notNull().default(sql`'{}'::text[]`),
    source: text().notNull().default('panel'),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index().on(t.siteId), check('workflows_status_check', sql`${t.status} IN ('draft', 'active', 'archived')`)],
);

export const workflowVersions = pgTable(
  'workflow_versions',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    workflowId: uuid()
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    version: integer().notNull(),
    definition: jsonb().$type<WorkflowDefinition>().notNull(),
    source: text().notNull().default('panel'),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.workflowId, t.version.desc())],
);

export const testPlans = pgTable(
  'test_plans',
  {
    id: uuid().primaryKey().defaultRandom(),
    siteId: uuid()
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    status: text({ enum: ['draft', 'ready'] }).notNull().default('draft'),
    config: jsonb().$type<PlanConfig>().notNull(),
    notes: text().notNull().default(''),
    source: text().notNull().default('panel'),
    schedule: text(),
    lastScheduledAt: timestamp({ withTimezone: true }),
    /** Why the last scheduled start was refused */
    scheduleError: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check('test_plans_status_check', sql`${t.status} IN ('draft', 'ready')`)],
);

export const RUN_STATUSES = ['queued', 'starting', 'running', 'stopping', 'completed', 'stopped', 'failed', 'canceled'] as const;
export const ACTIVE_RUN_STATUSES = ['queued', 'starting', 'running', 'stopping'] as const;
export const LIVE_RUN_STATUSES = ['starting', 'running', 'stopping'] as const;

export const runs = pgTable(
  'runs',
  {
    id: uuid().primaryKey().defaultRandom(),
    planId: uuid().references(() => testPlans.id, { onDelete: 'set null' }),
    siteId: uuid()
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    kind: text().notNull(),
    status: text({ enum: RUN_STATUSES }).notNull().default('queued'),
    trigger: text().notNull().default('panel'),
    config: jsonb().$type<RunnerConfig>().notNull(),
    planSnapshot: jsonb().$type<PlanConfig | Record<string, never>>().notNull().default({}),
    workerId: text(),
    /** Number of workers the run is split across (1 = not distributed); workerId is the lead worker */
    shards: integer().notNull().default(1),
    /** Runs browser workflows, so only workers with Chromium may take it (or its helper slots) */
    browser: boolean().notNull().default(false),
    /** How many of the shards run on test servers; the others run on this server's workers */
    testServerCount: integer().notNull().default(0),
    /** The test servers: chosen in the plan, or picked by label when a worker takes the run */
    testServerIds: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    testServerLabel: text(),
    summary: jsonb().$type<Record<string, any>>(),
    capacity: jsonb().$type<Record<string, any>>(),
    thresholdsPassed: boolean(),
    stopReason: text(),
    error: text(),
    logs: text(),
    isBaseline: boolean().notNull().default(false),
    /** The caller's own id for this run */
    externalRef: text(),
    /** Hash of caller and Idempotency-Key, so a repeated request cannot start a second run */
    idempotencyKey: text().unique(),
    /** Hash of what was asked for; the same key with another request is an error */
    idempotencyRequest: text(),
    /** Webhook events created so far: 0 = none, 1 = started, 2 = finished */
    notified: smallint().notNull().default(0),
    createdAt: createdAt(),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.siteId, t.createdAt.desc()),
    index().on(t.status, t.createdAt),
    index().on(t.planId),
    index().on(t.externalRef),
    index().on(t.createdAt).where(sql`notified < 2`),
    check('runs_status_check', sql`${t.status} IN ('queued', 'starting', 'running', 'stopping', 'completed', 'stopped', 'failed', 'canceled')`),
  ],
);

/** Per-second time series — the largest table in the database (the retention policy applies to it). */
export const runMetrics = pgTable(
  'run_metrics',
  {
    runId: uuid()
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    t: integer().notNull(),
    ts: timestamp({ withTimezone: true }).notNull(),
    vus: integer().notNull().default(0),
    rps: real().notNull().default(0),
    iters: real().notNull().default(0),
    errRate: real().notNull().default(0),
    avg: real(),
    p50: real(),
    p90: real(),
    p95: real(),
    p99: real(),
    max: real(),
    bytesIn: bigint({ mode: 'number' }).notNull().default(0),
    bytesOut: bigint({ mode: 'number' }).notNull().default(0),
    dropped: integer().notNull().default(0),
    checksFail: integer().notNull().default(0),
    genCpu: real(),
    resource: jsonb().$type<Reading>(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.t] })],
);

export const apiTokens = pgTable(
  'api_tokens',
  {
    id: uuid().primaryKey().defaultRandom(),
    name: text().notNull(),
    tokenHash: text().notNull().unique(),
    prefix: text().notNull(),
    /** No default on purpose: every insert has to say what the key may do. Keys from before scopes became "admin". */
    scope: text({ enum: SCOPES }).notNull(),
    /** null = every site. Ids of deleted sites stay, so a key never widens when a site goes away. */
    siteIds: uuid().array(),
    expiresAt: timestamp({ withTimezone: true }),
    /** The replaced secret keeps working until previousExpiresAt, so clients can switch without downtime */
    previousHash: text(),
    previousExpiresAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    lastUsedAt: timestamp({ withTimezone: true }),
  },
  (t) => [check('api_tokens_scope_check', sql`${t.scope} IN ('read', 'run', 'manage', 'admin')`)],
);

export const webhooks = pgTable('webhooks', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  url: text().notNull(),
  events: text().array().$type<WebhookEvent[]>().notNull(),
  siteId: uuid().references(() => sites.id, { onDelete: 'cascade' }),
  /** Encrypted with the auth secret; it has to be readable to sign with it */
  secret: text().notNull(),
  enabled: boolean().notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Outbox: an event is stored before it is sent, so a restart loses nothing. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid().primaryKey().defaultRandom(),
    webhookId: uuid()
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    runId: uuid().references(() => runs.id, { onDelete: 'set null' }),
    event: text().$type<WebhookEvent | 'ping'>().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    status: text({ enum: ['pending', 'delivered', 'failed'] }).notNull().default('pending'),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    responseStatus: integer(),
    error: text(),
    createdAt: createdAt(),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.webhookId, t.createdAt.desc()),
    index().on(t.nextAttemptAt).where(sql`status = 'pending'`),
    check('webhook_deliveries_status_check', sql`${t.status} IN ('pending', 'delivered', 'failed')`),
  ],
);

/** Computers and servers elsewhere that run tests for this LoadLab. They only ever connect to us (lib/test-servers.ts). */
export const testServers = pgTable(
  'test_servers',
  {
    id: uuid().primaryKey().defaultRandom(),
    name: text().notNull(),
    kind: text({ enum: TEST_SERVER_KINDS }).notNull(),
    location: text().notNull().default(''),
    labels: text().array().notNull().default(sql`'{}'::text[]`),
    /** null until it has been paired */
    keyHash: text(),
    /** One-time code; it is gone after its first use */
    pairHash: text().unique(),
    pairExpiresAt: timestamp({ withTimezone: true }),
    /** What it last said about itself */
    info: jsonb().$type<Partial<Report>>().notNull().default({}),
    lastSeenAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [check('test_servers_kind_check', sql`${t.kind} IN ('computer', 'server')`)],
);

export const settings = pgTable('settings', {
  key: text().primaryKey(),
  value: jsonb().notNull(),
});

// ---------------------------------------------------------------------------
// Better Auth (drizzle adapter; field names per Better Auth 1.7 + twoFactor plugin)
// ---------------------------------------------------------------------------

export const user = pgTable('user', {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique(),
  emailVerified: boolean().notNull().default(false),
  image: text(),
  twoFactorEnabled: boolean().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const session = pgTable(
  'session',
  {
    id: text().primaryKey(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    token: text().notNull().unique(),
    ipAddress: text(),
    userAgent: text(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index().on(t.userId)],
);

export const account = pgTable(
  'account',
  {
    id: text().primaryKey(),
    accountId: text().notNull(),
    providerId: text().notNull(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: timestamp({ withTimezone: true }),
    refreshTokenExpiresAt: timestamp({ withTimezone: true }),
    scope: text(),
    password: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index().on(t.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index().on(t.identifier)],
);

export const twoFactor = pgTable(
  'two_factor',
  {
    id: text().primaryKey(),
    secret: text().notNull(),
    backupCodes: text().notNull(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    verified: boolean(),
    failedVerificationCount: integer(),
    lockedUntil: timestamp({ withTimezone: true }),
  },
  (t) => [index().on(t.secret), index().on(t.userId)],
);

// --- OAuth 2.1 provider for MCP clients (@better-auth/mcp) and its JWT signing keys ---

const ts = () => timestamp({ withTimezone: true });

export const jwks = pgTable('jwks', {
  id: text().primaryKey(),
  publicKey: text().notNull(),
  privateKey: text().notNull(),
  alg: text(),
  crv: text(),
  createdAt: ts().notNull(),
  expiresAt: ts(),
});

export const oauthClient = pgTable(
  'oauth_client',
  {
    id: text().primaryKey(),
    clientId: text().notNull().unique(),
    clientSecret: text(),
    clientDiscoveryId: text(),
    disabled: boolean().default(false),
    skipConsent: boolean(),
    enableEndSession: boolean(),
    subjectType: text(),
    scopes: text().array(),
    clientCredentialsScopes: text().array(),
    userId: text().references(() => user.id),
    name: text(),
    uri: text(),
    icon: text(),
    contacts: text().array(),
    tos: text(),
    policy: text(),
    softwareId: text(),
    softwareVersion: text(),
    softwareStatement: text(),
    redirectUris: text().array().notNull(),
    postLogoutRedirectUris: text().array(),
    backchannelLogoutUri: text(),
    backchannelLogoutSessionRequired: boolean(),
    tokenEndpointAuthMethod: text(),
    applicationType: text(),
    jwks: text(),
    jwksUri: text(),
    grantTypes: text().array(),
    responseTypes: text().array(),
    requirePKCE: boolean(),
    dpopBoundAccessTokens: boolean().default(false),
    referenceId: text(),
    metadata: jsonb(),
    createdAt: ts(),
    updatedAt: ts(),
  },
  (t) => [index().on(t.userId)],
);

export const oauthResource = pgTable('oauth_resource', {
  id: text().primaryKey(),
  identifier: text().notNull().unique(),
  name: text().notNull(),
  accessTokenTtl: integer(),
  refreshTokenTtl: integer(),
  signingAlgorithm: text(),
  signingKeyId: text(),
  allowedScopes: text().array(),
  customClaims: jsonb(),
  dpopBoundAccessTokensRequired: boolean().default(false),
  disabled: boolean().default(false),
  policyVersion: integer().default(1),
  metadata: jsonb(),
  createdAt: ts(),
  updatedAt: ts(),
});

export const oauthClientResource = pgTable(
  'oauth_client_resource',
  {
    id: text().primaryKey(),
    clientId: text()
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: 'cascade' }),
    resourceId: text()
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: 'cascade' }),
    metadata: jsonb(),
    createdAt: ts(),
  },
  (t) => [index().on(t.clientId), index().on(t.resourceId)],
);

export const oauthRefreshToken = pgTable(
  'oauth_refresh_token',
  {
    id: text().primaryKey(),
    token: text().notNull().unique(),
    clientId: text()
      .notNull()
      .references(() => oauthClient.clientId),
    sessionId: text().references(() => session.id, { onDelete: 'set null' }),
    userId: text()
      .notNull()
      .references(() => user.id),
    referenceId: text(),
    authorizationCodeId: text(),
    resources: text().array(),
    requestedUserInfoClaims: text().array(),
    scopes: text().array().notNull(),
    expiresAt: ts(),
    createdAt: ts(),
    revoked: ts(),
    rotatedAt: ts(),
    rotationReplayResponse: text(),
    rotationReplayExpiresAt: ts(),
    authTime: ts(),
    confirmation: jsonb(),
  },
  (t) => [index().on(t.clientId), index().on(t.sessionId), index().on(t.userId), index().on(t.authorizationCodeId)],
);

export const oauthAccessToken = pgTable(
  'oauth_access_token',
  {
    id: text().primaryKey(),
    token: text().unique(),
    clientId: text()
      .notNull()
      .references(() => oauthClient.clientId),
    sessionId: text().references(() => session.id, { onDelete: 'set null' }),
    userId: text().references(() => user.id),
    referenceId: text(),
    authorizationCodeId: text(),
    resources: text().array(),
    requestedUserInfoClaims: text().array(),
    refreshId: text().references(() => oauthRefreshToken.id),
    scopes: text().array().notNull(),
    expiresAt: ts(),
    createdAt: ts(),
    revoked: ts(),
    confirmation: jsonb(),
  },
  (t) => [index().on(t.clientId), index().on(t.sessionId), index().on(t.userId), index().on(t.authorizationCodeId), index().on(t.refreshId)],
);

export const oauthConsent = pgTable(
  'oauth_consent',
  {
    id: text().primaryKey(),
    clientId: text()
      .notNull()
      .references(() => oauthClient.clientId),
    userId: text().references(() => user.id),
    referenceId: text(),
    resources: text().array(),
    requestedUserInfoClaims: text().array(),
    scopes: text().array().notNull(),
    createdAt: ts(),
    updatedAt: ts(),
  },
  (t) => [index().on(t.clientId), index().on(t.userId)],
);

export const oauthClientAssertion = pgTable('oauth_client_assertion', {
  id: text().primaryKey(),
  expiresAt: ts().notNull(),
});

export const authSchema = {
  user,
  session,
  account,
  verification,
  twoFactor,
  jwks,
  oauthClient,
  oauthResource,
  oauthClientResource,
  oauthRefreshToken,
  oauthAccessToken,
  oauthConsent,
  oauthClientAssertion,
};
