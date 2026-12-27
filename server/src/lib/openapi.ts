import { z } from 'zod';
import pkg from '../../package.json' with { type: 'json' };
import { SCOPES } from './access.js';
import { AGENT_ENDPOINTS, ENDPOINTS, OPEN_ENDPOINTS, type Endpoint } from './endpoints.js';
import * as responses from './responses.js';
import * as schemas from './schemas.js';

/** Schemas that several endpoints share get their own name in the document. */
const NAMED: Record<string, z.ZodType> = {
  SiteInput: schemas.SiteInputSchema,
  SafetyLimits: schemas.SafetySchema,
  Target: schemas.TargetSchema,
  WorkflowInput: schemas.WorkflowInputSchema,
  WorkflowDefinition: schemas.WorkflowDefinitionSchema,
  Step: schemas.StepSchema,
  PlanInput: schemas.PlanInputSchema,
  PlanConfig: schemas.PlanConfigSchema,
  StartInput: schemas.StartInputSchema,
  WebhookInput: schemas.WebhookInputSchema,
  RunOn: schemas.RunOnSchema,
  ...Object.fromEntries(Object.entries(responses).filter(([name]) => !['Anything', 'RUN_STATUS'].includes(name))),
  RunStatus: responses.RUN_STATUS,
};

const TAGS: Record<string, string> = { me: 'General', dsl: 'General', overview: 'General', 'openapi.json': 'General', health: 'Health', 'test-servers': 'Test servers', agent: 'Test server gateway', ready: 'Health', tokens: 'API keys', settings: 'System' };
const tagOf = (path: string) => {
  const part = path.split('/')[2];
  return TAGS[part] ?? part[0].toUpperCase() + part.slice(1);
};
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** The OpenAPI 3.1 document of the REST API, built from the endpoint table that also enforces scopes and request bodies. */
export function buildOpenApi() {
  const registry = z.registry<{ id: string }>();
  const names = new Map<z.ZodType, string>();
  const name = (schema: z.ZodType, fallback: string) => {
    if (!names.has(schema)) {
      names.set(schema, fallback);
      registry.add(schema, { id: fallback });
    }
    return names.get(schema)!;
  };
  for (const [key, schema] of Object.entries(NAMED)) name(schema, key);
  const refTo = (schema: z.ZodType, fallback: string): object =>
    schema instanceof z.ZodArray && !names.has(schema) ? { type: 'array', items: refTo(schema.element as z.ZodType, fallback) } : ref(name(schema, fallback));

  const paths: Record<string, Record<string, unknown>> = {};
  const parameters: [z.ZodObject, { schema?: unknown; name: string; description?: string }[]][] = [];
  const add = (route: string, e: Omit<Endpoint, 'scope'> & Partial<Endpoint>, security: object[] = []) => {
    const [method, url] = route.split(' ');
    const Name = e.id[0].toUpperCase() + e.id.slice(1);
    const params: Record<string, unknown>[] = [...url.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    if (e.starts) {
      params.push({
        name: 'Idempotency-Key',
        in: 'header',
        description: 'Any text of up to 200 characters that is unique for this start. Repeating the request with it answers with the same run and `replayed: true`. It is valid as long as the run exists.',
        schema: { type: 'string', maxLength: 200 },
      });
    }
    if (e.query) {
      const query = Object.keys(e.query.shape).map((key) => ({ name: key, in: 'query', required: !e.query!.shape[key].safeParse(undefined).success }));
      params.push(...query);
      parameters.push([e.query, query]);
    }
    const content = e.stream ? { 'text/event-stream': { schema: { type: 'string' } } } : { 'application/json': { schema: refTo(e.response, `${Name}Response`) } };
    const error = (description: string) => ({ description, content: { 'application/json': { schema: ref('ApiError') } } });
    const needs = e.scope && `Needs the \`${e.scope}\` scope${e.allSites ? ' and a key for all sites' : ''}.`;
    (paths[url.replace(/:(\w+)/g, '{$1}')] ??= {})[method.toLowerCase()] = {
      operationId: e.id,
      tags: [tagOf(url)],
      summary: e.summary,
      description: [e.description, needs].filter(Boolean).join('\n\n') || undefined,
      ...(e.scope ? { 'x-scope': e.scope } : { security }),
      parameters: params.length ? params : undefined,
      requestBody: e.body && { required: !e.body.safeParse({}).success, content: { 'application/json': { schema: refTo(e.body, `${Name}Body`) } } },
      responses: {
        200: { description: 'OK', content },
        ...(e.body || e.query ? { 400: error('The request does not match, or breaks a limit') } : {}),
        ...(e.scope ? { 401: error('Unknown, revoked or expired key'), 403: error('The key lacks the scope or is limited to other sites') } : {}),
        ...(url.includes(':') ? { 404: error('Not found, or not visible for this key') } : {}),
        ...(e.starts || e.id === 'updateSite' || e.id === 'deleteSite' || e.id === 'deleteRun' || e.id === 'checkRegression' ? { 409: error('Not possible in the current state') } : {}),
        ...(e.id === 'getReadiness' ? { 503: { description: 'Not ready', content } } : {}),
      },
    };
  };
  for (const [route, e] of Object.entries({ ...OPEN_ENDPOINTS, ...ENDPOINTS })) add(route, e);
  for (const [route, { open, ...e }] of Object.entries(AGENT_ENDPOINTS)) add(route, e, open ? [] : [{ testServerKey: [] }]);

  const options = { io: 'input', unrepresentable: 'any', uri: (id: string) => `#/components/schemas/${id}` } as const;
  const clean = (o: object) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== '$schema' && k !== '$id'));
  for (const [query, params] of parameters) {
    const { properties } = z.toJSONSchema(query, options) as { properties: Record<string, { description?: string }> };
    for (const p of params) {
      const { description, ...schema } = properties[p.name];
      Object.assign(p, { description, schema });
    }
  }
  const generated = z.toJSONSchema(registry, options).schemas as Record<string, object>;

  // JSON round trip: drops undefined fields, so the served and the committed document are the same
  return JSON.parse(
    JSON.stringify({
      openapi: '3.1.0',
      info: {
        title: 'LoadLab API',
        version: pkg.version,
        description: `Send an API key as \`Authorization: Bearer ll_…\`. Scopes, from least to most: ${SCOPES.map((s) => `\`${s}\``).join(', ')}; each includes the ones before it. Objects can get new fields at any time. Guide: docs/managed-install.md`,
        license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
      },
      servers: [{ url: '/' }],
      security: [{ apiKey: [] }],
      paths,
      components: {
        securitySchemes: {
          apiKey: { type: 'http', scheme: 'bearer' },
          testServerKey: { type: 'http', scheme: 'bearer', description: 'Key of a test server; it works for the test server gateway only' },
        },
        schemas: Object.fromEntries(Object.keys(generated).sort().map((k) => [k, clean(generated[k])])),
      },
    }),
  );
}
