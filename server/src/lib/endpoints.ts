import type { Rule } from './access.js';

/**
 * Every REST endpoint behind authentication, and the scope it needs. A route that is missing here answers 403
 * (test/endpoints.test.ts fails on it), and so does a site-limited key on an `allSites` one.
 * Which records a site-limited key sees inside an endpoint is decided in services.ts.
 */
export const ENDPOINTS: Record<string, Rule> = {
  'GET /api/me': { scope: 'read' },
  'GET /api/dsl': { scope: 'read' },
  'GET /api/overview': { scope: 'read', allSites: true },

  'GET /api/users': { scope: 'admin', allSites: true },
  'POST /api/users': { scope: 'admin', allSites: true },
  'DELETE /api/users/:id': { scope: 'admin', allSites: true },

  'GET /api/sites': { scope: 'read' },
  'POST /api/sites': { scope: 'manage', allSites: true },
  'GET /api/sites/:id': { scope: 'read' },
  'PUT /api/sites/:id': { scope: 'manage' },
  'DELETE /api/sites/:id': { scope: 'manage' },
  'GET /api/sites/:id/benchmark': { scope: 'read' },
  // sends a request to the site
  'POST /api/sites/:id/probe': { scope: 'run' },

  'GET /api/workflows': { scope: 'read' },
  'POST /api/workflows': { scope: 'manage' },
  'POST /api/workflows/validate': { scope: 'read' },
  'POST /api/workflows/import-har': { scope: 'manage' },
  'GET /api/workflows/:id': { scope: 'read' },
  'PUT /api/workflows/:id': { scope: 'manage' },
  'DELETE /api/workflows/:id': { scope: 'manage' },
  'POST /api/workflows/:id/duplicate': { scope: 'manage' },
  'GET /api/workflows/:id/versions': { scope: 'read' },
  'POST /api/workflows/:id/debug': { scope: 'run' },

  'GET /api/plans': { scope: 'read' },
  'POST /api/plans': { scope: 'manage' },
  'POST /api/plans/preview': { scope: 'read' },
  'GET /api/plans/:id': { scope: 'read' },
  'PUT /api/plans/:id': { scope: 'manage' },
  'DELETE /api/plans/:id': { scope: 'manage' },
  'POST /api/plans/:id/start': { scope: 'run' },

  'GET /api/runs': { scope: 'read' },
  'GET /api/runs/compare': { scope: 'read' },
  'GET /api/runs/:id': { scope: 'read' },
  'GET /api/runs/:id/metrics': { scope: 'read' },
  'GET /api/runs/:id/live': { scope: 'read' },
  'POST /api/runs/:id/gate': { scope: 'read' },
  'POST /api/runs/:id/stop': { scope: 'run' },
  'POST /api/runs/:id/rerun': { scope: 'run' },
  // moves the reference that the regression gate compares with
  'POST /api/runs/:id/baseline': { scope: 'manage' },
  'DELETE /api/runs/:id': { scope: 'manage' },

  // addresses can contain a token of the receiver
  'GET /api/webhooks': { scope: 'manage' },
  'POST /api/webhooks': { scope: 'manage' },
  'GET /api/webhooks/:id': { scope: 'manage' },
  'PUT /api/webhooks/:id': { scope: 'manage' },
  'DELETE /api/webhooks/:id': { scope: 'manage' },
  'POST /api/webhooks/:id/secret': { scope: 'manage' },
  'POST /api/webhooks/:id/test': { scope: 'manage' },
  'GET /api/webhooks/:id/deliveries': { scope: 'manage' },

  'GET /api/system': { scope: 'read', allSites: true },
  'POST /api/system/cleanup': { scope: 'admin', allSites: true },
  'GET /api/settings': { scope: 'read', allSites: true },
  'PUT /api/settings': { scope: 'admin', allSites: true },

  'GET /api/tokens': { scope: 'admin', allSites: true },
  'POST /api/tokens': { scope: 'admin', allSites: true },
  'POST /api/tokens/:id/rotate': { scope: 'admin', allSites: true },
  'DELETE /api/tokens/:id': { scope: 'admin', allSites: true },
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
};
