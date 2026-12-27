# Tenant load tests

Open a site's Settings. Add every extra hostname to the existing allowlist and add targets individually or paste a targets array using Edit as JSON.
Use synthetic data and public variables. Site settings and run snapshots are visible to authorized operators.

```json
[
  {"name":"Green","baseUrl":"https://example.com/green","tag":"S","weight":2,"variables":{"region":"north"},"marker":"canary-green"},
  {"name":"Blue","baseUrl":"https://example.com/blue","tag":"L","weight":1,"variables":{"region":"south"},"marker":"canary-blue"}
]
```

Relative paths and `{{baseUrl}}` use the assigned target. Absolute URLs keep their original meaning.
Target variables override flow and site variables. Each VU keeps its assignment across iterations,
including in distributed runs. Weights apply to VUs. Request proportions vary with response time and
VU scheduling. New plans recommend constant arrival rate (open model). Check dropped iterations and
generator CPU warnings before interpreting throughput.

An empty list preserves single-site behavior. Targeted HTTP runs follow redirects one hop at a time: each
destination must be on the allowlist and each response is searched for foreign markers. A redirect that
leaves the allowlist, loops or names no location fails the step, so a run never measures empty redirects.
Set `followRedirects: false` on a step to inspect the redirect itself. The same rules hold for page assets.
Run details and `summary.steps` show HTTP counts, latency and failures grouped by target and tag
(`dimension` is `target` or `tag`). Only the first 25 names and first 25 distinct tags get separate rows.
The overflow label is U+001F on the wire. Browser steps retain their existing separate timing semantics.

## Isolation

Omit markers to disable the check. Otherwise supply a distinct, non-overlapping plain text canary for
every target. Use at least two targets. A literal foreign marker anywhere in an HTTP response body,
including a page asset, aborts the run. The result includes the VU, iteration, flow, step, method and
target names. Marked runs omit debug previews and load assets sequentially. Browser workflows cannot
be used with markers. This detects only visible canaries. Missing markers and encoded canaries do not
establish isolation.

## Resource probe

Register one URL on the site for the shared machine. Only the lead worker polls it, once per second.
Both the current and compiled host lists must allow it. No redirects, credentials in URLs or arbitrary
query strings are accepted. The timeout is 950 ms and the decoded response limit is 2 MB. Missing
samples raise a warning. Use a dedicated endpoint with one of the following representations.

- JSON gauges such as `{"cpuCores":0.75,"memoryBytes":67108864,"diskBytes":1073741824,"pgConnections":5}`.
  CPU is consumption in cores. PostgreSQL connections are optional.
- Prometheus text from node_exporter (CPU counter deltas without idle and iowait, total minus available memory,
  root filesystem size minus free bytes), or cAdvisor CPU usage, working set and filesystem usage.
  Filter cAdvisor to the intended leaf containers upstream to avoid double counting.
  Normalized gauges `loadlab_cpu_cores`, `loadlab_memory_bytes`, `loadlab_disk_bytes` and PostgreSQL
  `pg_stat_activity_count` or `pg_stat_database_numbackends` are also accepted.
  A node_exporter in a container only sees the disk of the machine with
  `-v /:/host:ro,rslave` and `--path.rootfs=/host`. Without them there is no disk value.
- Netdata `/api/v1/allmetrics?format=json`: system CPU without idle and iowait, system RAM used and root disk
  space used in binary units. Netdata 2 has no charts per core by default, so the worker asks
  `/api/v1/info` on the same server once for the number of cores, with the same credentials. A proxy in front
  has to allow both addresses.

Tested with node_exporter 1.13.1 and Netdata 2.13.1 (`server/test/e2e/exporters.ts`). node_exporter matches the kernel's
own counters. Netdata gives a percentage of the CPU time that the machine got, so on a virtual machine whose host is
overloaded its value is too high. Prefer node_exporter for capacity estimates. If the endpoint lacks a value, the run
shows a warning that names it.

For bearer authentication, mount a read-only secret at `/run/secrets/loadlab-probes` on every worker.
Use a protected JSON file keyed by site UUID. Each value contains the exact registered HTTPS `url`
and a `token`. The worker refuses to send the token after a URL change. Keep the file outside the
repository and restrict access to the worker account. No Docker socket is needed.

## Capacity

Completed constant-rate, constant-VU and breakpoint runs with a probe show a tenant estimate.
The calculation sums sampled CPU core-seconds and divides by requests in matching seconds.
Peak measured memory and used disk are conservatively reserved as shared overhead. Edit machine
size, safety margin, per-tenant idle CPU (1000 mCPU = one core), memory and storage costs, extra
active memory, users per active tenant, requests per user per second and activity percentages.
All activity percentages are shares of registrations. Active counts round up.

The estimate searches for the largest registration count within every budget. Breakpoint runs
also cap demand at the highest healthy throughput after the safety margin. Fixed-load projections
assume linear cost and can exceed the tested rate. Validate them at the proposed load. The inputs
are local assumptions and reset when leaving the report.

## Regression gate

Mark a completed load run as baseline. Open another completed run on that site and expand Regression
gate, or POST to `/api/runs/{id}/gate` with an API key and JSON. The MCP tool `regression_gate` takes
the same fields plus `id`. An optional `baselineId` selects another completed run from the same site.
Compare like workloads and machine sizes. Defaults are shown below.

```sh
bun server/src/gate.ts https://example.com "$RUN_ID" \
  '{"p95Pct":10,"errorPoints":0.5,"cpuPct":15,"memoryPct":10}' < "$API_KEY_FILE"
```

Limits are maximum relative increases, except error rate which uses percentage points. A missing
metric or positive growth from a zero baseline fails its check. Exit codes are 0 for pass, 1 for
regression or missing measurements and 2 for invalid requests or service failure.

## Local fixture

With the usual Compose credentials configured, set PUBLIC_URL to http://localhost:8090 and
WORKER_REPLICAS to 2. Use the local demo overlay with the base file. Export ADMIN_PASSWORD for the
test client. The demo script creates a site and keeps its runs for inspection.

```sh
docker compose -p loadlab-dev -f docker-compose.yml -f docker-compose.demo.yml up -d --build loadlab worker target
BASE_URL=http://localhost:8090 TARGET_URL=http://target:8080 bun server/test/e2e/tenants.ts
```
