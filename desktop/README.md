# repo-harness desktop

Native desktop app for the repo-harness Operator console, built with NSH v0.8.1 (`app/`, `nsh.json`) and a Rust host module (`ext/repo-harness-native`).

## How it starts

1. Reads the login shell environment once through `$SHELL -ilc` with a UUID marker and `/usr/bin/env -0`. A Finder or Dock launch has only the system PATH, so the `rh` CLI and its tools come from this environment.
2. Spawns `rh operator serve --port 0 --exit-on-stdin-close` with the captured environment and parses the single-line JSON handshake (`{"url":"http://127.0.0.1:<port>","write_token":"...","protocol":4}`).
3. Verifies `GET /healthz` for Operator Protocol 4 and the exact `board_protocol` required by the desktop decoder. If the server reports an older protocol or omits `board_protocol`, the app instructs the user to run `rh update` before it opens the console.
4. Keeps `write_token` in Rust memory (`ext/repo-harness-native/src/state.rs`). TSX reads JSON APIs directly from `127.0.0.1` (`nsh.json` restricts network capability to loopback and `openUrl` to `http`/`https`) and sends writes through `OperatorHost.postWrite`, which injects `X-Repo-Harness-Write-Token`.
5. Publishes host transitions (`starting`, `ready`, `error`, `serve_exited`, `stopped`) through a monotonic status sequence and `OperatorHost.waitStatus(after_seq)`.
6. Closes the managed server cleanly when quitting (`Application.on("quit")`, component cleanup, `libc::atexit`, and `--exit-on-stdin-close` on crashes or `SIGKILL`).

## Develop

Requires `nsh` v0.8.1, Rust (`edition = "2024"`, Rust >= 1.85), `bun`, and an `rh` CLI on `PATH` with Operator Protocol 4 and a matching Board Protocol:

```bash
bun install
bun run typecheck
bun run test
bun run start      # run with NSH dev host and hot reload
bun run build      # compile TSX bundle into .nsh/out/
```

Run the package command on the target OS. Packages go to `.nsh/out/` by default.

| OS | Command | Output |
| --- | --- | --- |
| macOS | `bun run package:macos` | Ad hoc signed `.app` bundle |
| Windows | `bun run package:windows` | `.zip` archive |
| Linux | `bun run package:linux` | `.tar.gz` archive |

To package for Apple silicon in a custom output folder, run this command.

```bash
nsh package --target macos --arch arm64 -o /tmp/rh-nsh-pkg
```

## Host acceptance checks (coordinator)

`bun run typecheck` and `bun run test` run Rust unit tests (`ext/repo-harness-native`) and headless NSH TSX suites without launching the packaged `.app` or spawning `rh`. Run host acceptance on a packaged `.app` with a disposable `HOME`:

- **D1 (Protocol 3 rejection)**: launch against a Protocol 3 `rh` binary and verify `StartupErrorView` displays `serve_url_invalid` / `protocol_unsupported` with diagnostics and zero orphan `rh` processes after quit.
- **D2 (Protocol 4 live)**: launch against a Protocol 4 `rh` wrapper in an isolated `HOME` with a registered repository, verify child `rh operator serve --port 0 --exit-on-stdin-close`, navigate workspaces in Light and Dark themes, and verify the child server exits cleanly on quit.
