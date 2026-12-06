# Kanban runtime observations

The operator console reads a separate runtime overlay. Observations never admit work, release leases, accept results or change evidence. The overlay uses `repo-harness.runtime-overlay.v7`. The configured service has no task identity source, so its `badges` array is empty and its `native_sources` array is empty.

`herdr-core` is the default and single runtime source for `rh operator serve` on macOS, Linux and Windows. When `rh operator serve` starts without `--runtime-status-config`, it connects to the `herdr-core` selected by `HC_SESSION` or `HC_SOCKET` (default `source_host: "local"`, `deadline_ms: 2000`). If `hc` is unreachable or below the version pin, `/api/v1/runtime/status` reports unavailable without blocking server startup.

```sh
rh operator serve
```

`operator serve` needs the `operator` plugin. Add it to an explicit list with `rh install --plugins <your plugins>,operator`. Without the plugin, the command exits 1 and prints this repair.

## Explicit herdr-core config

To override `source_host` or `deadline_ms`, supply an absolute `repo-harness.runtime-config.v2` config path with `rh operator serve --runtime-status-config /authorized/runtime-config.json`:

```json
{
  "protocol": "repo-harness.runtime-config.v2",
  "kind": "herdr-core",
  "source_host": "authorized-host",
  "deadline_ms": 1000
}
```

The config names no core and no socket. The service reads the core that its environment selects (`HC_SESSION` or `HC_SOCKET`), through the typed `hc` helpers in `src/effects/terminal/herdr-core.ts`. It reads only terminals with the label `repo-harness.role=task-session`.

Before it reads terminals, the service runs `hc server status --json`. The core identity is `core.id`. The version must be at or above `min_version` of the package file `src/core/terminal/herdr-core-pin.json`. A core below the pin is unavailable with `hc_version_mismatch` and shows the expected and the actual version. A status read starts a stopped core; this is hc behavior.

The service opens one `hc events` stream before HTTP serving. Its first snapshot completes the subscription. Each later event invalidates the cache; a `missed` notice starts a new source epoch. Each refresh is a new one-shot `hc events` snapshot. The snapshot `seq` is the revision of every terminal in it. When the stream ends, the service reconnects after one second, and checks the version again first. GET only reads the cache. Shutdown closes only its own `hc` children and timer. Five minutes without a successful snapshot marks data stale; silent working agents do not become errors.

hc `idle`, `working` and `blocked` are agent observations. hc `done` displays "Idle · not seen". It does not mean accepted completion. A terminal without a status report, or with another state, is `unknown`. The blocking reason is unknown. hc has no pane, workspace or agent-session field, so the overlay has none. Titles, cwd, argv, terminal text and the per-terminal scope token are excluded from the public projection.

## Dev activity response v2

`GET /api/v1/dev-activity` returns `repo-harness.dev-activity.v2`. Update the browser and server together. The decoder rejects v1 snapshots. Items no longer contain `ledger`, `agent` or `runtime_blocked`. Ledger source health and owner/runtime attention kinds are removed. Items require a branch. Git and GitHub facts define cards. GitHub merge readiness and open Human Decisions define attention. The five board columns remain; no current source supplies Planned items.

Runtime source health remains separate from task identity.

### Breaking change: native capture and classic Herdr configs are retired

- The Python PTY capture helper, the `native` runtime capture source, and the `operator capture` subcommand are removed. `herdr-core` is now the single runtime status source. A config with `"kind": "native"` fails closed with `runtime_config_native_capture_retired`. Omit `--runtime-status-config` to use the default `herdr-core` source, or replace the file with the `"kind": "herdr-core"` shape above.
- The classic Herdr adapter (Herdr 0.9.5, socket protocol 22) stays removed. A config with `"kind": "herdr"` fails with `runtime_config_classic_herdr_retired`. Remove `herdr_session` and `socket_path`, set `"kind": "herdr-core"`, and start `rh operator serve --runtime-status-config /authorized/runtime-config.json` again.
- Overlay v6 caches are rejected; the desktop console and server share `repo-harness.runtime-overlay.v7` with empty `native_sources`.

Task badge binding through a manifest stays removed. No task association comes from titles, cwd or other local guesses.

Backend tests use a fake `hc` that writes the probed hc wire format. They cover the version check, the pin, reconnect, `missed` and the HTTP cache path. The adapter does not install a daemon or start a provider.
