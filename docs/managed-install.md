# Run LoadLab from another system

This guide is for operators and control panels that install LoadLab and drive it over its API.

## Install without a terminal

`docker-compose.managed.yml` runs a released image, reads every secret from a file and needs no sign-in. Use it on its
own, not together with `docker-compose.yml`. Compose 2.24 or newer.

1. Create four files in a directory that only root can open. The containers run as different users, so the files
   themselves are world-readable:

   ```bash
   install -d -m 700 /srv/loadlab/secrets && cd /srv/loadlab/secrets
   openssl rand -hex 24 > postgres_password
   openssl rand -hex 32 > auth_secret
   openssl rand -hex 16 > admin_password
   echo "ll_$(openssl rand -hex 32)" > api_key
   chmod 444 *
   ```

2. Start it and wait until every container is healthy:

   ```bash
   export SECRETS_DIR=/srv/loadlab/secrets PUBLIC_URL=https://loadlab.example.com LOADLAB_IMAGE=<released image>
   docker compose -f docker-compose.managed.yml up -d --wait
   ```

3. Use the key from `api_key`: `GET /api/me` answers with its scope.

| Secret file | Variable | Used for |
|---|---|---|
| `postgres_password` | `POSTGRES_PASSWORD_FILE`, `DATABASE_PASSWORD_FILE` | Database password. Postgres reads it only when the volume is created. |
| `auth_secret` | `BETTER_AUTH_SECRET_FILE` | Signs sessions and encrypts stored secrets. Changing it signs everybody out. Keep a copy with your backups. |
| `admin_password` | `ADMIN_PASSWORD_FILE` | First dashboard user (`ADMIN_EMAIL`). Read only while there are no users. |
| `api_key` | `BOOTSTRAP_API_KEY_FILE` | First API key: `ll_` and at least 32 random characters. `BOOTSTRAP_API_KEY_SCOPE` sets its scope (default `admin`). |

`REDIS_URL_FILE`, `DATABASE_URL_FILE`, `MCP_TOKEN_FILE` and `SMTP_PASS_FILE` work the same way. Setting both `NAME` and
`NAME_FILE` stops the start with an error, and so does an empty or unreadable file.

**Ports:** only the API listens on the host, on `BIND:PORT` (default `127.0.0.1:8080`). Put a TLS proxy in front, or
attach the proxy to the `edge` network and use `loadlab:8080`. Postgres (5432) and Redis (6379) are on an internal network
without a published port. Workers accept no connections. They need outgoing access to the tested sites, and the API
needs it for the page inspector.

**Containers** run with a read-only root file system, without root, without capabilities and with `no-new-privileges`.
Only `/tmp` is writable, in memory. `server/test/e2e/install.ts` checks this on a running stack.

**Restarts** create nothing twice. LoadLab remembers which value of `api_key` it has applied:

- To replace the key, write a new value and recreate the `loadlab` container. The old one stops working.
- To replace it without downtime, use `POST /api/tokens/{id}/rotate` with `overlapSec`. A restart does not bring the value
  from the file back, neither after a rotation nor after the key was revoked.
- If all keys are lost: `docker compose exec loadlab bun src/cli.ts create-key NAME --scope admin`.

| Address | Answers | Use it for |
|---|---|---|
| `GET /api/health` | 200 while the process runs | Liveness, restarts |
| `GET /api/ready` | 200, or 503 with `postgres` / `redis` set to `false` | Readiness, load balancers, waiting for an install |

Both work without a key. Workers have a container health check: they are healthy while they reach Redis.

Do not install LoadLab on the server that it tests, or its own load becomes part of the result.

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
