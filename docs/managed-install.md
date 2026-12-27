# Run LoadLab from another system

This guide is for operators and control panels that install LoadLab and drive it over its API.

## API keys

Send a key as `Authorization: Bearer ll_…`. REST and MCP follow the same rules.

| Scope | May do |
|---|---|
| `read` | View sites, workflows, plans, runs, metrics and system status. Check a run with the regression gate. |
| `run` | `read`, plus start, stop, rerun and debug, and fetch a page of a site once (`probe`) |
| `manage` | `run`, plus edit sites, workflows and plans, set baselines and delete runs |
| `admin` | `manage`, plus users, API keys, settings and data cleanup |

The scope of every endpoint and MCP tool is listed in one place, `server/src/lib/endpoints.ts`. An endpoint that is
missing there answers 403 to everybody.

```bash
curl -X POST https://loadlab.example.com/api/tokens -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"name":"CI","scope":"run","siteIds":["<site id>"],"expiresAt":"2030-01-01T00:00:00Z"}'
```

- **`scope`** defaults to `read`.
- **`siteIds`** limits the key to these sites. Everything that belongs to another site answers 404, and endpoints about
  all sites (system status, overview, new sites) answer 403. Shared workflows can be used but not changed. Such a key
  also cannot change which hosts its site may reach. Admin keys cannot be limited. Workflows of a deleted site become
  shared modules, so delete those that other keys must not read.
- **`expiresAt`** is optional. An expired key answers 401.
- Header, variable and dataset values of a site are shown to `manage` and `admin` only. Lower scopes get their names.
- `GET /api/me` tells a key what it may do (`access`).

**Replace a secret** with `POST /api/tokens/{id}/rotate`. The key keeps its id, scope and sites. With
`{"overlapSec":3600}` the old secret works for another hour, otherwise it stops at once.

**Upgrading:** keys created before scopes existed become `admin` for all sites without an expiry date, which is what they
could do before. The migration sets this once and there is no default afterwards. Review them under Settings and
replace them with narrower keys. `MCP_TOKEN` also has the `admin` scope. MCP clients that sign in with OAuth get `manage`.
