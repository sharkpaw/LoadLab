# LoadLab desktop app

Makes a computer a [test server](../docs/test-servers.md) and opens the LoadLab dashboard in the same window.

| Part | What it does |
|---|---|
| `src-tauri/` | The app ([Tauri](https://tauri.app)): window, menu bar, settings, key in the system's credential store |
| `ui/` | The page of this computer. The dashboard is a remote page and has no access to the app. |
| `loadlab-agent` | The test server itself, built from `server/src/agent.ts` into one program. The app sends it key and settings over stdin. |
| `k6` | The official k6 release |

## Build

You need [Bun](https://bun.sh), [Rust](https://rustup.rs) and, on macOS, the Xcode command line tools.

```bash
cd desktop
bun install
bun run build      # src-tauri/target/release/bundle/macos/LoadLab.app
bun run test
```

`scripts/prepare.ts` runs before every build. It builds `loadlab-agent` and downloads k6 once from its GitHub release. The build stops
if the SHA-256 digest differs from the one in the script. When `K6_VERSION` in the `Dockerfile` changes, change it there too.

On Windows use `bunx tauri build --bundles nsis`, on Linux `--bundles deb`
([system packages](https://tauri.app/start/prerequisites/#linux)).

The app is signed ad hoc, not with a developer certificate. On another Mac, open it the first time with a right click → **Open**. macOS
also asks again for access to the key after each new build, because it cannot tell that it is the same app.

The app and LoadLab have to be built from the same version; see *needs an update* in [Test servers](../docs/test-servers.md).
