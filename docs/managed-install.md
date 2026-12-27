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

## Use the REST API

`docs/openapi.json` describes every endpoint (OpenAPI 3.1), with the scope it needs (`x-scope`). A running server returns the
document of its own version at `GET /api/openapi.json`. It is generated from the table that also enforces scopes and request
bodies, and CI fails if it is out of date. Sign-in for the dashboard (`/api/auth/*`) is not part of it; use an API key.

Start a test and connect it to your own records:

```bash
curl -X POST https://loadlab.example.com/api/plans/$PLAN_ID/start -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -H "Idempotency-Key: deploy-4711" -d '{"externalRef":"deploy-4711"}'
```

- **`externalRef`** (up to 200 characters) is stored with the run, returned with it and sent with webhooks. `GET
  /api/runs?externalRef=deploy-4711` finds it. It does not have to be unique.
- **`Idempotency-Key`** makes a start safe to repeat after a timeout. The same key from the same caller returns the first run with
  `"replayed": true` and starts nothing, even when requests arrive together or a new start would be refused by now. With
  another plan or `externalRef` it answers 409. A key is valid as long as its run exists.

Both also work for `POST /api/runs/{id}/rerun` and `POST /api/workflows/{id}/debug`, and as arguments of the MCP tool
`start_test_plan`. Errors have the form `{"error":"…","details":[…]}`.

## Webhooks

LoadLab can report runs to another system. Create a webhook under Settings or with a `manage` key:

```json
POST /api/webhooks
{ "name": "Control panel", "url": "https://panel.example.com/hooks/loadlab", "events": ["run.finished", "run.failed"], "siteId": null }
```

| Event | Sent when |
|---|---|
| `run.started` | Load starts |
| `run.finished` | A run completed, was stopped or was canceled (`run.status`). `run.thresholdsPassed` tells whether it met its limits. |
| `run.failed` | A run failed |
| `run.isolation` | A response contained the marker of another target. Sent in addition to `run.failed`. |
| `run.regression` | A completed run is worse than the baseline **of the same plan** by the default limits of the regression gate. Sent in addition to `run.finished`. |

**Content:** `id`, `event`, `createdAt` and `run` with names, ids, status, times, your `externalRef` and a summary (requests, error rate, rates, latency).
Response bodies, log lines and error texts are never included. For a failed run, open `run.url` or read the run over the API.

**Signature:** deliveries follow [Standard Webhooks](https://www.standardwebhooks.com). `webhook-signature` is `v1,` and the
base64 HMAC-SHA256 of `{webhook-id}.{webhook-timestamp}.{body}`. The key is the base64 part of the secret after `whsec_`. The
secret is shown once; `POST /api/webhooks/{id}/secret` creates a new one. Check the signature and the time, and compare the raw
body, not a parsed copy.

**Delivery:** answer with 2xx within 10 seconds. Anything else, redirects included, is repeated after 30 seconds, 2 and 10 minutes,
1, 3, 6 and 12 hours. The same `webhook-id` can arrive more than once, so ignore ids that you have seen. The order is not
guaranteed. `GET /api/webhooks/{id}/deliveries` shows the last 50, `POST /api/webhooks/{id}/test` sends a `ping`.

**Allowed addresses:** the address is entered by a user, but requested by the LoadLab server, which can reach internal systems. So
LoadLab only sends to `https` addresses whose host resolves to public IP addresses. It refuses private, loopback, link-local and
other special ranges, in every spelling, both when the webhook is saved and before every delivery, and it connects to exactly the IP
address it has checked.

If the receiver is on a private network, the operator lists its host name in `WEBHOOK_PRIVATE_HOSTS` (comma-separated, for example
`panel,10.0.0.5`). These hosts may be private and use `http`. Link-local addresses, where clouds keep their metadata, stay blocked.

The secrets are stored encrypted with the auth secret. After changing that one, create new webhook secrets.

## Test live systems safely

Every site can have safety limits. They hold for every test, whether it is started in the dashboard, over the API, over
MCP or on a schedule. Only keys with the `manage` scope can change them.

Mark a live system with `production`. Limits that you don't set then use safe defaults:

```json
PUT /api/sites/{id}
{
  "production": true,
  "safety": {
    "maxRate": 5,
    "hours": { "timeZone": "Europe/Berlin", "start": "01:00", "end": "05:00", "days": [1, 2, 3, 4, 5] },
    "allowedWrites": [{ "method": "POST", "path": "/login" }]
  }
}
```

| Field | Production default | Checked before a test starts | Enforced while it runs |
|---|---|---|---|
| `maxRate` (requests/s) | 10 | Arrival rate × average requests per iteration | k6 waits before each request; workers share the limit |
| `maxVus` | 10 | Highest number of users in the profile | The k6 scenario cannot start more |
| `maxDurationSec` | 600 | Planned duration | k6 ends the load on time. The worker stops a k6 that runs over by a minute. |
| `safeMethodsOnly` | `true` | Every step, including shared modules | Every request with its final address, and every redirect |
| `stopErrorRate` (0-1) | 0.05 | | Stops the run when more requests fail within 10 seconds (within a minute on slow tests), from 5 requests on |
| `hours` | none | The whole test must fit into the hours | Stops the run when the hours end |

- `safety` is replaced as a whole. A field that is left out uses the default, `null` turns that limit off. `limits` in the
  answer shows what is in effect.
- LoadLab cannot know the quiet hours of a system, so `hours` has no default. Set them for live systems. `days` are the
  days on which the hours start (1 = Monday).
- `allowedWrites` are exceptions to `safeMethodsOnly`. Method and path have to match completely, including the query string.
  `*` stands for one part of the path (`/*/login`). Paths with `..`, `//` or encoded slashes never match. A `GET` address that
  changes data cannot be detected; leave such addresses out of your workflows.
- The rate counts requests that LoadLab sends, on average over a few seconds. Within a single second there can be one more per
  worker. If a machine stalls, k6 can send what was due at once. So a machine has to respond promptly before a limited test starts on
  it, or the test is refused; and if more than twice its share leaves within a second, the test stops. The resource probe adds one
  request per second to its own endpoint.
- Browser workflows cannot run while `maxRate` or `safeMethodsOnly` is set, because Chromium sends requests on its own.
- A refused start answers 400 (plan over a limit) or 409 (outside the hours). A refused schedule shows its reason in
  `scheduleError` of the plan.
- Limits cannot change while a test runs on the site (409). If they change while a test is queued, it is canceled.
- Limits belong to a site entry, not to a host. If two sites point at the same host, give both the limits.
