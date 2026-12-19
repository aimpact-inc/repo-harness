# A0 seat mailbox capability matrix

Measured on 2026-12-19 on macOS 26.5 arm64 with `rh` 0.43.0 and `hc` 0.1.23. The checkout was at `560214929cc7b4235cba0a7932c798a02f3e5ee0` with the probe added. The first run recorded the Claude and agy versions. The reach rerun started neither host. [A0 profile measurement decision](https://github.com/aimpact-inc/repo-harness/issues/4350#issuecomment-7869387365)

**Native** means the named check used the real seat path and has run evidence below. For Codex and Pi reach, the client replaced the host command after the generated Seatbelt wrapper and environment arguments. A **profile measurement** runs the client under a worker policy generated directly by the production Seatbelt builder. **Unavailable** means the measured configuration refused the operation. **Open** means A0 still needs a qualifying run. No Herdr fallback was exercised.

| Check | Claude 2.1.353 | Codex 0.177.3 | Pi 1.10.0 | agy 1.6.1 |
|---|---|---|---|---|
| Wake in a plain interactive CLI | **Open** in A0. Owner spike used Channel in Bypass mode. | **Open** in A0. Owner spike used `codex queue`. | **Open** in A0. Owner spike used `triggerTurn`. | **Open** in A0. Owner spike used shared mode. |
| Real `rh` seat launch | **Open.** The `worker-opus` preflight refused exhausted weekly quota. Reset `2026-12-19 22:00 UTC`. | **Native.** `hc get` observed the live issue worker with a Codex foreground. | **Open.** `worker-light` returned launch argv. Interactive Pi startup was outside this reach run. | **Open.** The `worker-neon` preflight refused exhausted weekly quota. Reset `2026-12-21 04:14:58 UTC`. |
| Reach a Supervisor fixture under macOS Seatbelt | **Profile measurement.** The client initialized and read a letter once over Unix and TCP under the Claude `worker-opus` workspace policy. | **Native.** The client initialized and read a letter once over Unix and TCP under the `worker` wrapper. | **Native.** The client initialized and read a letter once over Unix and TCP under the `worker-light` wrapper. | **Profile measurement.** The client initialized and read a letter once over Unix and TCP under the agy `worker-neon` workspace policy. |
| Reach under Linux `bwrap` | **Open.** No Linux test host. | **Open.** No Linux test host. | **Open.** No Linux test host. | **Open.** No Linux test host. |
| Reach under Codex `workspace-write` | **Unavailable.** Codex-only mode. | **Unavailable** with `network_access=false`. Both socket operations returned `EPERM` under the standalone Codex sandbox. | **Unavailable.** Codex-only mode. | **Unavailable.** Codex-only mode. |
| MCP tool isolation | **Open.** No Claude seat startup to observe loaded tools. | **Open.** No inventory of inherited tools in the live seat. | **Open.** Generated argv enabled `builtin:mcp` and omitted `--no-mcp` for this configured seat. Loaded tools were unobserved. | **Open.** No agy seat startup to observe tools. |
| Process and sandbox ownership of tools and hooks | **Open.** No tool or hook ran. | **Open.** The reach client ran under Seatbelt. Native tool and hook processes were unobserved. | **Open.** The reach client ran under Seatbelt. Generated argv declared explicit extensions. Native tool and hook processes were unobserved. | **Open.** Shared-server tool and hook PIDs were unobserved. This leaves the condition for the private-server check unresolved. |
| Native wake triggers the inbox hook | **Open.** Channel in normal permission mode was unmeasured. | **Open.** The reach client did not exercise `codex queue` or an inbox hook. | **Open.** The reach client did not exercise `triggerTurn` or an inbox hook. | **Open.** The reach client did not exercise interactive shared mode or an inbox hook. |
| Busy state during a native wake | **Open.** No Channel turn sampled. | **Open.** A working seat snapshot is available. There was no `idle → working → idle` trace around `codex queue`. | **Open.** No Pi wake turn sampled. | **Open.** No `idle → working → idle` trace around `agy --server -i`. |
| Back-to-back messages start no second turn | **Open.** Channel delivery was unmeasured. | **Open.** `codex queue` delivery was unmeasured. | **Open.** Pi extension delivery was unmeasured. | **Open.** Shared-server delivery was unmeasured. |
| Unattended cold start | **Open.** Normal-mode Channel confirmation was unmeasured. Development Channel confirmation was left to a person. | **Open.** Cold wake was unmeasured. | **Open.** Cold wake was unmeasured. | **Open.** Cold wake and private-server startup were unmeasured. |
| Mail after session replacement | **Open.** Session replacement was unmeasured. | **Open.** Session replacement was unmeasured. | **Open.** Session replacement was unmeasured. | **Open.** Session replacement was unmeasured. |

The fixture adapts the owner probe's MCP initialization and read-once test letter to a Unix socket in a private directory under `/private/tmp` and a TCP listener on `127.0.0.1`. Each client verifies the same reply sequence. The fixture runs in the Herdr core's process tree. The client runs in a child under the generated seat policy. The probe uses cached quota readings and the config reader and sandbox builder from the same installed `rh`. This measures two candidate transports for A1. A1 owns the production address, protocol and caller rights.

The standalone Codex test applies `workspace-write` with network access off. On macOS `rh` uses its outer Seatbelt policy for the seat and passes `-s danger-full-access` to Codex inside that policy. Run the standalone test outside the seat to avoid applying another sandbox from the enclosing seat. From the writer seat the Pi and standalone Codex wrappers exited `71` before starting the client.

## Reproduce the reach run

Run this command from the worktree root on the macOS Herdr machine.

```sh
hc exec --cwd "$PWD" --env "PATH=$PATH" --timeout 90 python3 scripts/seat-mailbox-a0.py
```

The command exits `1` if a route or socket check fails. The JSON lines distinguish refusal before client startup from a socket error inside the client. A run with `--control-only` exercises the same fixture with no seat wrapper.

## Run evidence

The Herdr rerun exited `1` after the two standalone Codex socket denials. Both unwrapped controls and all eight Seatbelt client calls reached the same fixture. The `profile` records give the exhausted windows and reset times from the cached quota report. The first run observed `seat_quota_exhausted` for both `worker-opus` and `worker-neon`.

```jsonl
{"at":"2026-12-19T15:12:18.623+00:00","event":"fixture","pid":51729,"unix_root":"/private/tmp","tcp_host":"127.0.0.1"}
{"at":"2026-12-19T15:12:18.918+00:00","event":"reach","scope":"control_same_enclosing_sandbox","transport":"unix","exit":0,"result":"read_once","pid":51752,"ppid":51729,"seatbelt_marker":false}
{"at":"2026-12-19T15:12:19.107+00:00","event":"reach","scope":"control_same_enclosing_sandbox","transport":"tcp","exit":0,"result":"read_once","pid":51775,"ppid":51729,"seatbelt_marker":false}
{"at":"2026-12-19T15:12:19.257+00:00","event":"profile","seat":"worker-opus","runtime":"claude","source":"worker_profile","edit_scope":"workspace","quota_read_at":"2026-12-19T15:01:10.254Z","quota_account":"claude","quota_state":"exhausted","exhausted_windows":[{"window":"seven_day","resets_at":"2026-12-19T22:00:00.000Z"}]}
{"at":"2026-12-19T15:12:19.365+00:00","event":"reach","scope":"seatbelt_claude","transport":"unix","exit":0,"result":"read_once","pid":51789,"ppid":51729,"seatbelt_marker":true}
{"at":"2026-12-19T15:12:19.477+00:00","event":"reach","scope":"seatbelt_claude","transport":"tcp","exit":0,"result":"read_once","pid":51790,"ppid":51729,"seatbelt_marker":true}
{"at":"2026-12-19T15:12:19.501+00:00","event":"version","host":"codex","value":"codex-cli 0.177.3"}
{"at":"2026-12-19T15:12:19.683+00:00","event":"launch","host":"codex","seat":"worker","result":"seatbelt_argv","pi_no_mcp":false,"pi_builtin_mcp":false,"pi_managed_extensions":false,"codex_outer_seatbelt":true}
{"at":"2026-12-19T15:12:19.803+00:00","event":"reach","scope":"seatbelt_codex","transport":"unix","exit":0,"result":"read_once","pid":51802,"ppid":51729,"seatbelt_marker":true}
{"at":"2026-12-19T15:12:19.981+00:00","event":"reach","scope":"seatbelt_codex","transport":"tcp","exit":0,"result":"read_once","pid":51865,"ppid":51729,"seatbelt_marker":true}
{"at":"2026-12-19T15:12:20.300+00:00","event":"version","host":"pi","value":"1.10.0"}
{"at":"2026-12-19T15:12:20.445+00:00","event":"launch","host":"pi","seat":"worker-light","result":"seatbelt_argv","pi_no_mcp":false,"pi_builtin_mcp":true,"pi_managed_extensions":true,"codex_outer_seatbelt":false}
{"at":"2026-12-19T15:12:20.548+00:00","event":"reach","scope":"seatbelt_pi","transport":"unix","exit":0,"result":"read_once","pid":52057,"ppid":51729,"seatbelt_marker":true}
{"at":"2026-12-19T15:12:20.646+00:00","event":"reach","scope":"seatbelt_pi","transport":"tcp","exit":0,"result":"read_once","pid":52097,"ppid":51729,"seatbelt_marker":true}
{"at":"2026-12-19T15:12:20.759+00:00","event":"profile","seat":"worker-neon","runtime":"agy","source":"worker_profile","edit_scope":"workspace","quota_read_at":"2026-12-19T15:01:10.254Z","quota_account":"agy_gemini","quota_state":"exhausted","exhausted_windows":[{"window":"weekly","resets_at":"2026-12-21T04:14:58.000Z"}]}
{"at":"2026-12-19T15:12:20.849+00:00","event":"reach","scope":"seatbelt_agy","transport":"unix","exit":0,"result":"read_once","pid":52157,"ppid":51729,"seatbelt_marker":true}
{"at":"2026-12-19T15:12:20.929+00:00","event":"reach","scope":"seatbelt_agy","transport":"tcp","exit":0,"result":"read_once","pid":52228,"ppid":51729,"seatbelt_marker":true}
{"at":"2026-12-19T15:12:21.033+00:00","event":"reach","scope":"codex_workspace_write_network_off","transport":"unix","exit":1,"result":"socket_error","error":"EPERM"}
{"at":"2026-12-19T15:12:21.139+00:00","event":"reach","scope":"codex_workspace_write_network_off","transport":"tcp","exit":1,"result":"socket_error","error":"EPERM"}
```

The `hc get t79c --json` projection records the live issue worker. Its `working` result comes from this A0 work session.

```json
{"address":"t79c","state":"live","status":{"app":"codex","state":"working"},"seat":"worker","issue":"4350","foreground":"codex"}
```
