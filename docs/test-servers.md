# Test servers

LoadLab runs tests on its own workers. That is fine for light and scheduled tests, but a small server cannot make much load, and a
load generator should not run on the machine it tests. **Test servers** are other machines that send the load: your own computer, or
another server. Plans, results, limits and settings stay in LoadLab.

- A test server only connects **out**, to the HTTPS address of LoadLab. No port is opened, and Postgres and Redis stay private.
- It runs k6 with the test that LoadLab has compiled and signed. There is no way to run a command, a script or read a file on it.
- Its owner decides which hosts can be tested from there, how much CPU tests may use, and can pause it at any time.

## Add a test server

Open **Test servers → Add test server** (administrators only). The machine is connected with a pairing code that works once and
for 10 minutes. LoadLab then gives it a key of its own, which is good for nothing but being this test server.

### A computer

The desktop app runs on macOS (Windows and Linux can be built from the same source). It needs no Docker; k6 is inside.
Build it as described in [desktop/README.md](../desktop/README.md).

Open LoadLab in the app, sign in and add a test server there: **Open in the LoadLab app** fills in address and code. Or type both
into the app. The key is kept in the keychain of the system.

In the app you

- approve the hosts that tests may reach. When a test asks for a new one, it is listed under *Waiting for your approval*,
- set how many CPU cores and virtual users tests may use,
- see the running test, stop it, or pause the computer for new tests. The menu bar shows the same in short.

The computer stays awake while a test runs. If it is put to sleep anyway, the test ends.

### Another server

LoadLab shows a `docker run` command and a Compose file with the code already in them. The container has no root, no
capabilities and a read-only file system. The key is stored in the volume at `/data`.

| Variable | Description |
|---|---|
| `LOADLAB_URL` | Address of LoadLab |
| `LOADLAB_PAIRING_CODE` | The one-time code. A new code replaces the stored key. |
| `LOADLAB_KEY` or `LOADLAB_KEY_FILE` | The key itself instead of a code, for unattended installs |
| `ALLOWED_HOSTS` | Hosts that tests may reach, comma-separated. `*.example.com` includes all subdomains, `*` every public address. |
| `PRIVATE_HOSTS` | Hosts that tests may reach although they are in a private network |
| `MAX_CPU` | CPU cores for tests (default: all) |
| `MAX_USERS` | Most virtual users (default: estimated from CPU and memory) |
| `LOADLAB_ALLOW_HTTP` | `true` allows a LoadLab address without HTTPS. The key then travels unencrypted; only for private networks. |

For another system that installs test servers, `POST /api/test-servers` with `"issueKey": true` answers with the permanent key.
Put it into a file and set `LOADLAB_KEY_FILE`; then no volume is needed.

The test server has to have the same version as LoadLab, because both must have the same k6 scripts. After an update of LoadLab it is
shown as *needs an update* until it has the new version too. The dashboard shows the image set in `TEST_SERVER_IMAGE`; release
images know their own name. If you build LoadLab yourself, use the image you built.

## Choose where a test runs

In a plan, under **Where it runs**:

- **LoadLab itself**, the default,
- one or several **test servers**, with or without LoadLab,
- a **label**: any free test servers that have it.

With several places the load is split into equal shares that start at the same moment. In the API this is `options.runOn`:

```json
{ "testServers": ["<id>", "<id>"] }
{ "loadlab": true, "testServers": ["<id>"] }
{ "label": "frankfurt", "count": 2 }
```

A test does not start (409) if a chosen test server is offline, paused, outdated, too small for its share, or has not approved a host
of the site. If it is only busy, the test waits in the queue. Browser workflows run on LoadLab's own workers only.

## Read the results

A response time includes the way from the load generator to the site. The same site looks slower from a home connection than from
a server next to it. So every result says where the load came from and how long opening a connection took from there.

- The run page lists each place with its requests, connection time and CPU, and marks a load generator that was at its limit.
- Comparing two runs from different places shows a warning, and the regression gate refuses it (409). Use a baseline that was
  made from the same place.

## When the connection is lost

The test goes on. The test server keeps its measurements and sends them when the connection is back; nothing is counted twice, and
the seconds in between are filled in. While it is away, it watches the site's safety limits itself.

After 60 seconds without LoadLab it ends the test. LoadLab waits 15 seconds longer, then ends the run as *failed* with everything it
has received.

A test server that restarts, is removed or paired again loses its current test, and the run ends.

## Security

| Who | Is protected against |
|---|---|
| **The owner of the machine** | A test is only accepted with the signature of the LoadLab the machine was paired with (Ed25519), made for this machine and this request. It may only contain what the compiler produces: known k6 options, no scripts, no commands. The k6 scripts are part of the program, not sent by LoadLab. |
| | Tests only reach approved hosts. Private networks and this machine itself are closed unless a host is approved as private. This is checked before the test and by k6 on every new connection, so a changed DNS answer does not help. Link-local addresses, where clouds keep their metadata, always stay closed. |
| | k6 gets nothing from the environment of the machine and writes only into its own temporary directory, which is emptied after each test. |
| **LoadLab** | The key of a test server is stored as a hash and opens only the three addresses that test servers use. Everything a test server sends is checked and only reaches the run it was given. Removing it ends its test and its access at once. |
| **The tested site** | The site's [safety limits](managed-install.md#test-live-systems-safely) apply on every machine: rate (divided between the places), users, duration, methods, hours and error rate. A machine that is too busy to keep a rate limit does not start, and a burst ends the test. |

A test server receives the headers, variables and datasets of the sites it tests, because it sends them. Add only machines you trust
with your test accounts. That is why adding one needs an administrator.
