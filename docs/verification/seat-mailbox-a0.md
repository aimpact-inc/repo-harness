# A0 seat mailbox capability matrix

Measured from 2026-12-19 to 2026-12-21 on macOS 26.5 arm64 with `rh` 0.43.0 and `hc` 0.1.23. The original reach and wake runs used checkout `560214929cc7b4235cba0a7932c798a02f3e5ee0` with the probe added. The Claude and Pi startup observations ran on 2026-12-20. The first run recorded the Claude and agy versions. The reach rerun started neither host. [A0 profile measurement decision](https://github.com/aimpact-inc/repo-harness/issues/4350#issuecomment-7869387365)

The [live round trip](#live-round-trip-on-claude-and-agy) ran on 2026-12-22 with `rh` 0.44.0, Claude 2.1.355 and agy 1.6.2. Cells that link to it use those versions.

**Native** means the named check used the real seat path and has run evidence below. For Codex and Pi reach, the client replaced the host command after the generated Seatbelt wrapper and environment arguments. A **profile measurement** runs the client under a worker policy generated directly by the production Seatbelt builder. **Unavailable** means the measured configuration refused the operation. **Open** means A0 still needs a qualifying run. **Herdr fallback** means that a message used the route that Board selects for Claude and agy: `[rh-wake]` typed into the pane.

| Check | Claude 2.1.353 unless noted | Codex 0.177.3 unless noted | Pi 1.10.0 | agy 1.6.1 unless noted |
|---|---|---|---|---|
| Native wake in a real seat | **Open** for native Channel, which still needs a human confirmation. **Herdr fallback** works: in the [live round trip](#live-round-trip-on-claude-and-agy), three wakes started three turns, and each turn completed. | **Native.** `codex queue` woke an initialized thread and returned both test acknowledgments. | **Native.** `sendMessage` with `triggerTurn: true` woke the idle seat through the probe extension. Pi recorded a custom-message start. | **Herdr fallback.** A native wake needs the shared server. In the [shared-server run](#agy-shared-server-ownership) that server ran the tool and a hook outside the seat Seatbelt policy, and the PRD does not let a native wake weaken that sandbox. A private server in the seat sandbox is unmeasured. In the [live round trip](#live-round-trip-on-claude-and-agy), two fallback wakes started two turns, and each turn completed. |
| Real `rh` seat launch | **Herdr fallback.** In the [live round trip](#live-round-trip-on-claude-and-agy), `rh seats launch worker-sonnet-medium` opened the seat in Herdr.app, the hook bound the session, and the seat handled, acknowledged and reported each message. No question appeared. Two earlier diagnostics used the generated `worker-opus` command under stricter settings: [startup](#claude-default-permission-startup-diagnostic) and [one message](#claude-default-permission-live-message). Native readiness stays **Open**. | **Native.** The generated `worker` Seatbelt launch ran in owned Herdr terminals. | **Native.** The generated `worker-light` Seatbelt launch ran in owned Herdr terminals with an extra probe extension. | **Herdr fallback.** In the [live round trip](#live-round-trip-on-claude-and-agy), `rh seats launch worker-neon-high` opened the seat in Herdr.app, the hook bound the session, and the seat handled, acknowledged and reported each message. No question appeared, and the shared server stayed inactive. The [shared-server run](#agy-shared-server-ownership) is a separate **profile measurement**. |
| Reach a Supervisor fixture under macOS Seatbelt | **Profile measurement.** The client initialized and read a letter once over Unix and TCP under the Claude `worker-opus` workspace policy. | **Native.** The client initialized and read a letter once over Unix and TCP under the `worker` wrapper. | **Native.** The client initialized and read a letter once over Unix and TCP under the `worker-light` wrapper. | **Profile measurement.** The client initialized and read a letter once over Unix and TCP under the agy `worker-neon` workspace policy. |
| Reach under Linux `bwrap` | **Profile measurement.** Ubuntu 26.04 baseline: `/var/tmp` and TCP `read_once`; mailbox and `/tmp` `ENOENT`. #4382 launcher comparison: mailbox `--tmpfs` then `--bind`; `unix_mailbox`, `/var/tmp` and TCP `read_once`, `/tmp` `ENOENT`. [Linux evidence](seat-mailbox-a0-linux.md). | **Profile measurement.** Ubuntu 26.04 baseline: `/var/tmp` and TCP `read_once`; mailbox and `/tmp` `ENOENT`. #4382 launcher comparison: mailbox `--tmpfs` then `--bind`; `unix_mailbox`, `/var/tmp` and TCP `read_once`, `/tmp` `ENOENT`. [Linux evidence](seat-mailbox-a0-linux.md). | **Profile measurement.** Ubuntu 26.04 baseline: `/var/tmp` and TCP `read_once`; mailbox and `/tmp` `ENOENT`. #4382 launcher comparison: mailbox `--tmpfs` then `--bind`; `unix_mailbox`, `/var/tmp` and TCP `read_once`, `/tmp` `ENOENT`. [Linux evidence](seat-mailbox-a0-linux.md). | **Profile measurement.** Ubuntu 26.04 baseline: `/var/tmp` and TCP `read_once`; mailbox and `/tmp` `ENOENT`. #4382 launcher comparison: mailbox `--tmpfs` then `--bind`; `unix_mailbox`, `/var/tmp` and TCP `read_once`, `/tmp` `ENOENT`. [Linux evidence](seat-mailbox-a0-linux.md). |
| Reach under Codex `workspace-write` | **Unavailable.** Codex-only mode. | **Unavailable** with `network_access=false`. Both socket operations returned `EPERM` under the standalone Codex sandbox. | **Unavailable.** Codex-only mode. | **Unavailable.** Codex-only mode. |
| MCP tool isolation | **Open.** No tool ran in the cold-start-only diagnostic or the live message case. The live case used strict mailbox-only MCP and kept one persistent Bun child in Seatbelt. The Channel confirmation stopped before its inert fixture started. This is process evidence, not a tool inventory. | **Unavailable** on the observed `worker` route. The live `/mcp` view showed servers with tools. The config listed 13 servers, 11 enabled. | **Native** with `--no-mcp`. The `worker-light` probe reached idle with zero MCP tools registered or active. With `builtin:mcp` enabled, the earlier run had registered five. | **Unavailable** for processes in shared mode. In the [shared-server run](#agy-shared-server-ownership), the server started four user MCP servers outside Seatbelt, and the client started four in Seatbelt. The session denied `mcp(*)`. No MCP call ran, so the effect of that rule on a call is unmeasured. |
| Process and sandbox ownership of tools and hooks | **Partial.** In the [live round trip](#live-round-trip-on-claude-and-agy), the tool shell reported the sandbox marker. No run observed the process parents of a tool. In the [one-message diagnostic](#claude-default-permission-live-message), the seat and one persistent Bun child ran under Seatbelt. Event counts do not show hook parentage. | **Native.** The 0.177.3 shell payload ran as a direct child of the Codex foreground with the Seatbelt marker. On [0.179.0](#codex-01790-process-evidence), timing linked the queued inbox hook to a direct child of Codex. The tool shell reported the marker. Hook permissions remain unmeasured. | **Native.** The Bash pre-tool hook and the shell payload were direct children of the Pi foreground. The payload inherited the Seatbelt marker. | **Unavailable** in the seat sandbox in shared mode. In the [shared-server run](#agy-shared-server-ownership), the shell tool and a hook were direct children of the shared server and ran outside Seatbelt, while the client ran in it. The condition for the private-server check is true. In standalone mode, the tool shell of the [live round trip](#live-round-trip-on-claude-and-agy) reported the sandbox marker. No run observed its process parents. |
| Native wake triggers the inbox hook | **Open** for native Channel. On the **Herdr fallback**, each wake text in the [live round trip](#live-round-trip-on-claude-and-agy) made the seat read its mail, and the wake text is only `[rh-wake]`. The [one-message diagnostic](#claude-default-permission-live-message) recorded the inbox hook events. | **Native.** Both native queue submissions ran `UserPromptSubmit.inbox` and returned exit `0`. | **Native.** The custom-message wakes ran `UserPromptSubmit.inbox` and returned exit `0`. | **Herdr fallback.** No native wake ran, for the reason in the first row. Each wake text in the [live round trip](#live-round-trip-on-claude-and-agy) made the seat read its mail, and the wake text is only `[rh-wake]`. The run did not record hook events. |
| Busy state during a native wake | **Open** for native Channel. On the **Herdr fallback**, `hc events` reported `working` and then `done` for each wake of the [live round trip](#live-round-trip-on-claude-and-agy), and no execution slot stayed held. | **Native.** `hc get` reported `idle → working → done → working → done`, then `idle` later in the observation window. | **Native.** `hc get` reported `idle → working → done`. `done` releases the Board busy slot. A final literal `idle` was unobserved during the 35-second sample. | **Herdr fallback.** `hc events` reported `working` and then `done` for each wake of the [live round trip](#live-round-trip-on-claude-and-agy), and no execution slot stayed held. The [shared-server run](#agy-shared-server-ownership) showed the same states for a launch prompt. |
| Back-to-back messages start no second run | **Herdr fallback.** Two messages arrived approximately 5 s into a turn. The next turn started 0.2 s after that turn ended and handled both. No two turns ran at the same time. The seat put both results in one report. See the [live round trip](#live-round-trip-on-claude-and-agy). | **Unavailable** with two independent `codex queue` submissions. Both were accepted in one second and ran as two Herdr turns with separate inbox and Stop hooks. | **Native** at the agent-run level. Two `followUp` messages made one `agent_start`, one settle and one Herdr turn. Pi emitted three model-turn events including tool continuation and the follow-up. | **Herdr fallback.** Two messages arrived approximately 5 s into a turn. The same turn handled both, and the Supervisor closed their wake with no attempt. No second turn started. See the [live round trip](#live-round-trip-on-claude-and-agy). |
| Unattended cold start | **Open** for a cold mailbox wake. **Unavailable** for the local development Channel in default permission mode, where startup required interactive confirmation before launching the MCP client. The separate cold-start-only diagnostic reached `idle` at turn 0 with no extra consent and no mail or model turn. The live single synthetic message case started separately and stopped at tool permission before completing unattended handling. It is not an automated end-to-end read. | **Unavailable** for a zero-turn thread. The fresh TUI reached `idle` with a session ID, but `codex queue` returned “no rollout found” before its first turn. | **Native** with the probe extension. It delivered a pending test letter and obtained a reply on the first run of a new seat without keyboard input. | **Open.** A cold wake on the Herdr fallback and the startup of a private server are unmeasured. |
| Mail after session replacement | **Herdr fallback.** A message stored before `/clear` arrived one time, in the new session. The session ids at the send and at the acknowledgement were different. See the [live round trip](#live-round-trip-on-claude-and-agy). | **Native** after initialization. After the previous terminal closed, a queue to the replacement thread failed cold and succeeded after one seed turn. | **Native** with the probe extension. A letter posted after the original terminal closed was read by a new process and session. | **Herdr fallback, host only.** A message stored before `/new` arrived one time, in the new conversation. No product code types `/new`, and no product path keeps a message in the queue during an agy relaunch. See the [live round trip](#live-round-trip-on-claude-and-agy). |

The [isolated Pi CLI wake](#isolated-pi-cli-wake) records the 2026-12-20 scripted-provider measurement.

All four profiles kept the old inode (`ECONNREFUSED`) after socket replacement until a fresh wrapper launch reached the new inode ([Linux evidence](seat-mailbox-a0-linux.md#socket-replacement-comparison)).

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

## Codex and Pi wake run

On 2026-12-19 the probe launched four disposable Herdr terminals from the installed `rh` seat argv in this worktree. Codex used GPT-5.6-Luna at low reasoning. Pi used `magpie/group/deepseek-v4.1-flash`. Pi clamped the requested `off` setting to `low`. The launches kept the Seatbelt wrappers and installed hooks. Pi used a scratch session directory, an explicit probe extension and `--no-approve` for project-local resources. The second Codex launch disabled the update notice for that invocation.

The Pi extension watched a scratch letter file and called `pi.sendMessage` with `{ triggerTurn: true, deliverAs: "followUp" }` for each letter. It logged the session ID, native events and MCP registry counts. For Codex, `codex queue --thread <id> --message '[rh-wake] …'` targeted only the two probe threads. A short Python payload recorded its PID, parent PID and Seatbelt marker when each host ran one shell tool. The installed [inbox hook route](../../src/cli/hook/route-registry.ts) is a no-op in this revision. The hook evidence measures invocation. The replacement tests use explicitly selected fixture sessions. Assignment and mailbox recovery belong to A1.

### Codex evidence

The first session ID is `01a28ee8-aff2-7b20-8c6b-45d3516c729e`. A Herdr-tagged setup message created the first rollout and counted as turn 1. It was excluded from native wake evidence. The two native queue calls ran at `15:27:20 UTC` and returned message IDs `01a28eea-2a52-7ff0-a12d-bdaddf1a6be0` and `01a28eea-2ae4-77b2-bfc8-edc0b49900be`. The pane printed the assistant replies `A0-CODEX-ACK` and `A0-CODEX-SECOND`.

| UTC | Observation |
|---|---|
| 15:27:20.575 | `hc get t79n` reported `idle`, turn 1. |
| 15:27:21.941 | `working`, turn 1. |
| 15:27:22.227 | Inbox telemetry for the first queued message, exit `0`. |
| 15:27:26.899–26.949 | Stop telemetry returned `0`. Herdr reported `done`, turn 2. |
| 15:27:27.254–27.321 | Inbox telemetry returned `0`. Herdr reported `working`, turn 2. |
| 15:27:28.919–28.953 | Stop telemetry returned `0`. Herdr reported `done`, turn 3. |
| 15:27:44.711 | Herdr reported `idle`, turn 3, during the later MCP observation. |

The tool payload PID was `62506`, parent `47707`, the Codex foreground. Its Seatbelt marker was `true`. The live `/mcp` panel contained entries with nonzero tool counts. `codex mcp list --json` returned 13 configured servers, with 11 enabled.

The replacement `t79r` printed session ID `01a28eea-f2ba-7162-913c-0c41640e6cc4` in `/status`. `hc get` showed `idle`, turn 0. The first terminal was already closed when the cold queue at `15:28:58 UTC` returned `-32603`, “no rollout found for thread id”. One setup turn created the rollout. At `15:29:34 UTC`, the same native queue accepted message `01a28eec-3752-73e0-8bd5-7e21a8d258b7`. The inbox hook returned `0` at `15:29:38.088 UTC`. The pane printed `A0-CODEX-REPLACED` and ended on `done`, turn 2.

### Pi evidence

| UTC | Observation |
|---|---|
| 15:25:08.427 | `rh-a0-pi-qa1` started, Pi PID `47692`, Seatbelt marker `true`. |
| 15:25:41.858 | `hc get t79m` reported `idle`, turn 0. |
| 15:25:41.974–41.975 | `triggerTurn` sent `pi-1` while idle and `pi-2` while Pi was starting the run. |
| 15:25:42.037–42.055 | Inbox telemetry returned `0`. `before_agent_start` recorded `custom`, five registered MCP tools and zero active. `agent_start` fired once. Herdr reported `working`. |
| 15:25:47.707–47.827 | Pre-tool hook PID `51449` and tool payload PID `51454` had parent `47692`. The tool inherited the Seatbelt marker and printed `A0-TOOL-OK`. |
| 15:25:51.016–51.121 | One `agent_settled`. The pane printed `A0-PI-ACK` for both messages. Herdr reported `done`, turn 1. |
| 15:26:32.946 | The owned first session shut down. The controller then wrote `pi-3` before launching its replacement. |
| 15:26:36.809 | Replacement `rh-a0-pi-qa2` started with PID `56531` and the Seatbelt marker. |
| 15:26:37.013–37.127 | The extension sent `pi-3` while idle. Inbox telemetry returned `0`. `before_agent_start` recorded `custom`, with zero registered and active MCP tools. |
| 15:26:38.840 | The replacement settled and printed `A0-PI-REPLACED`. Herdr reported `done`, turn 1. |

At cleanup, `hc get` reported all four probe terminals as `finished`. The final Herdr turn counts were Pi 1 and 1, and Codex 3 and 2 including one setup turn in each Codex terminal.

## Codex 0.179.0 process evidence

Both runs on 2026-12-20 used isolated `worker-deep` seats on macOS arm64 with `hc` 0.1.23, installed `rh` 0.43.0, Bun 1.5.0 and `codex-cli` 0.179.0. Each `rh` launch record showed one `/usr/bin/sandbox-exec` wrapper.

### Herdr input

At 12:02:26 UTC, a controlled `hc send` follow-up produced one new direct child of the Codex foreground and one Codex `UserPromptSubmit.inbox` event in the isolated worktree. Herdr reported foreground PID `9470`. The worker confirmed that its shell had the Seatbelt marker.

| UTC | Observation |
|---|---|
| 12:02:26.376–26.411 | Direct child `39072` ran `zsh`. |
| 12:02:26.413–26.469 | The same PID ran the installed Bun executable. |
| 12:02:26.467–26.468 | The inbox hook started and finished with exit `0` during the Bun sample interval. |

### Native queue input

At 12:06:36 UTC, the observer submitted only `[rh-wake]` once with `codex queue` to the initialized, idle test thread. The observer did not resume the thread. The CLI returned exit `0`. The Codex foreground PID stayed at `45082`.

| UTC | Observation |
|---|---|
| 12:06:42.241–42.261 | New direct child `51736` ran `zsh`. |
| 12:06:42.263–42.304 | The same PID ran the installed Bun executable. |
| 12:06:42.303 | Exactly one new `UserPromptSubmit.inbox` event matched the native session. It returned exit `0` with `elapsed_ms` of `0.24`. |

Herdr reported `idle` on turn 1 before submission, `working` on turn 1 during the wake and `done` on turn 2 afterward. The worker returned `sandbox_marker_present` from its tool shell.

In both runs, the inbox event fell within the Bun interval of a direct child of Codex. The hook log has no PID, so the parentage finding relies on timing. The wrapper count and the shell marker do not measure the kernel permissions of the hook itself. These host checks establish neither native MCP isolation nor a live Supervisor mail and ACK exchange. Four-host acceptance remains open.

### Repeat on an owned diagnostic seat

1. Use only a `worker-deep` seat you own in an isolated worktree. Keep the installed hooks and host settings unchanged. Record the wrapper count from the `rh` launch record and the Codex foreground PID from Herdr.
2. Start with an initialized, idle thread. Use `proc_listchildpids` on its Codex foreground PID only. Exclude all existing children. Use `proc_pidpath` to classify only new direct children during the turn.
3. For the native run, send only `[rh-wake]` once through `codex queue` to that thread without a resume. For the separate Herdr run, send one controlled follow-up through `hc send`.
4. Check the session match locally. Compare the new inbox event time with the child samples and record the Herdr turn states. Have the worker report only whether `REPO_HARNESS_SEAT_SANDBOX` is present in its shell. Omit session identifiers, keys and user text from the record. Do not collect command arguments, transcripts or process environments.

## Isolated Pi CLI wake

On 2026-12-20 at 09:47 UTC, an isolated fixture on Mac arm64 with Bun 1.5.0 ran checkout `9efc6ced90a648a9a45b5dc6c4c7779dc8b6dfbb` for #4394. The fixture used the actual isolated `hc` core 0.1.23 and terminal, `selfLabelingArgv`, the candidate hook bundle in a temporary `BUN_INSTALL`, a foreground Supervisor, the mailbox CLI, and interactive Pi CLI 1.9.0 with `--offline` and a scripted provider. The orchestrator was a synthetic service-bound caller. All 32 checks passed and 0 failed.

The mailbox alone started one native Pi turn. The provider received the marker and the inbox line. Pi read and acknowledged the message, sent a report, and the orchestrator read and acknowledged it. One slot stayed held during the turn and none remained after. No new wake occurred. One submitted native wake had `turn_base` 0 and `attempts` 1. Both the extension report and the `hc` observation can release the slot. This run cannot distinguish which did.

The table records elapsed milliseconds from fixture start.

| Elapsed ms | Fixture observation |
|---|---|
| 4579 | `idle`, turn 0. |
| 5736 | `working`, turn 0. |
| 10183 | Message acknowledged. |
| 10531 | `done`, turn 1. |
| 10940 | Report acknowledged. |
| 10973 | Slot free. |
| 11162 | Terminal finished. |

Cleanup left the private inventory empty, removed the socket, and ended the private processes. The existing host core remained unchanged. This run did not exercise live credentials or models, Herdr.app, the seat sandbox, a login shell, or an actual seats launch. The [coordinator report](https://github.com/aimpact-inc/repo-harness/issues/4350#issuecomment-7884481377) and [earlier separate report](https://github.com/aimpact-inc/repo-harness/issues/4350#issuecomment-7884248657) supplied the source evidence.

## Claude Channel confirmation and Pi MCP isolation

On 2026-12-20 Claude 2.1.353 ran the generated `worker-opus` Seatbelt command with `--permission-mode default`, `--strict-mcp-config`, and the local development Channel fixture. A quota capture at `05:51:33.660 UTC` classified the Claude account as normal. At `05:55:15.178 UTC` the TUI offered the local development confirmation. The probe closed the terminal at turn zero and the fixture never started. The development flag presents consent for a local server during the Channel preview. [Claude Channel reference](https://code.claude.com/docs/en/channels-reference#test-during-the-research-preview)

Pi 1.10.0 ran the generated `worker-light` command with `--no-mcp` in place of `-e builtin:mcp`. A probe extension sampled tool metadata one second after `session_start`. At `05:55:16.791 UTC` the terminal was `idle`, turn zero, under Seatbelt. Pi had eight registered tools and four active tools, with zero MCP tools in either set. This records the observed inventory for that invocation.

Selected fields from the probe output; launch records, process IDs and terminal screen contents are omitted.

```jsonl
{"at":"2026-12-20T05:55:15.178Z","event":"startup","host":"claude","terminal":"t7bp","result":"development_channel_confirmation","turn":0,"client":"not_started"}
{"at":"2026-12-20T05:55:16.218Z","event":"closed","host":"claude","terminal":"t7bp","state":"finished","turn":0}
{"at":"2026-12-20T05:55:16.791Z","event":"startup","host":"pi","terminal":"t7bq","result":"inventory","status":"idle","turn":0,"seatbelt_marker":true,"registered":8,"active":4,"mcp_registered":0,"mcp_active":0}
{"at":"2026-12-20T05:55:16.882Z","event":"closed","host":"pi","terminal":"t7bq","state":"finished","turn":0}
```

Run the startup probes from the worktree root on the macOS Herdr machine. Each invocation owns and closes its diagnostic terminal. The probe logs structured metadata and a classified prompt observation or tool counts; it does not print terminal screen contents.

```sh
hc exec --cwd "$PWD" --env "PATH=$PATH" --timeout 65 python3 scripts/seat-mailbox-a0-startup.py claude
hc exec --cwd "$PWD" --env "PATH=$PATH" --timeout 60 python3 scripts/seat-mailbox-a0-startup.py pi
```

### agy availability

`agy --version` returned `1.6.1` and `agy server status` exited `0` with `Status: inactive`. The `05:48:57.903 UTC` quota cache showed `unknown` because `/usage` had returned invalid quota rows. The installed [agy seat launch](../../src/core/board/seats-dispatch/seat-launch.ts) includes `--dangerously-skip-permissions`. The live launch remains Open: the probe does not remove that flag or start a host. The status read opened no agy session and left the shared server inactive.

The #4421 source fix changed agy quota decoding. Actual native 1.6.1 usage independently showed weekly exhaustion despite a full five-hour window without a scheduled reset, so no agy live session started on that day.

## Live round trip on Claude and agy

On 2026-12-22 the owner approved one live run for each host ([#4459](https://github.com/aimpact-inc/repo-harness/issues/4459)). The run used the published `rh` 0.44.0, `hc` 0.1.23 and Herdr.app on macOS arm64, with [these steps](seat-mailbox-a0-live-run.md). The seats came from `rh seats launch`: `worker-sonnet-medium` on Claude 2.1.355 and `worker-neon-high` on agy 1.6.2. Both used the installed hooks and the usual launch permissions: `bypassPermissions` on Claude and `--dangerously-skip-permissions` on agy. A shell with the orchestrator address sent the messages.

| Case | Claude | agy |
|---|---|---|
| Launch | Turn 1. The session bound. | Turn 1. The session bound. |
| R1 round trip | One wake, one turn. Acknowledged, one report. | One wake, one turn. Acknowledged, one report. |
| R2 two messages, approximately 5 s into the R1 turn | One more wake and one more turn for both messages. Both acknowledged. One report with both results. | The R1 turn handled both. The second wake row is `closed` with `not_attempted`. Both acknowledged, one report each. |
| R3 new session | `/clear`. One wake, one turn in the new session. Acknowledged, one report. | `/new`. One wake, one turn in the new conversation. Acknowledged, one report. |
| Model turns | 4 | 3 |

| UTC | Claude, `hc events` | UTC | agy, `hc events` |
|---|---|---|---|
| 20:25:18.417 | `working`, R1 | 20:27:28.325 | `working`, R1 and R2 |
| 20:25:46.111 | `done`, turn 2 | 20:28:43.524 | `done`, turn 2 |
| 20:25:46.351 | `working`, R2 | 20:29:06.474 | `working`, R3 |
| 20:25:54.012 | `done`, turn 3 | 20:29:36.390 | `done`, turn 3 |
| 20:26:27.500 | `idle`, turn 4, from `/clear` | | |
| 20:26:27.735 | `working`, R3 | | |
| 20:26:36.621 | `done`, turn 5 | | |

- Each submitted wake has `herdr_fallback`, `submitted` and `attempts` 1. Each message was handled one time. `slots_held` was 0 at the end of each case.
- Herdr counts `/clear` on Claude as a turn, but no model ran.
- Each report had the correct result. The R1 reports say that `REPO_HARNESS_SEAT_SANDBOX` is set.
- The steps expected one report for each message. For R2 the Claude seat sent one report for two messages. The mailbox carried what the seat sent, so this is a choice of the model.
- For R3 on agy the assignment keeps the first session id, as the steps explain. The evidence for the new conversation is the pane, which showed the wake as its first prompt.
- No trust, permission or sign-in question appeared. `agy server status` returned `inactive` before the launch, during R1 and after R3. The seats changed no file in the worktree and posted nothing on the issue.

The run did not measure a native Channel wake, a cold wake at turn 0, a permission question on this route, or the process parents of the tools.

## agy shared-server ownership

On 2026-12-21 the owner approved one agy run. It used agy 1.6.1, `rh` 0.43.0 and Herdr on macOS arm64. One shared server, one client and one prompt ran. The weekly Gemini quota was at 100% after its reset.

`agy server start` ran outside Seatbelt with a clean environment. The client ran in a Herdr terminal under the `worker-neon` workspace policy from the production Seatbelt builder: `agy --server --model gemini-4-neon-low --settings <session settings> -i <prompt>`. The working folder was already in the trusted folders of the user. The session settings set the default agent mode and `request-review`, allowed only the exact probe command, and denied `write_file(*)` and `mcp(*)`. The run changed no saved setting, login or trust entry, and no permission question appeared.

An observer read the process table and `sandbox_check` for each new process, approximately 8 times each second. `sandbox_check` also reports a process that has ended as sandboxed, so the table has only the readings of live processes.

| Process | Parent | In Seatbelt |
|---|---|---|
| Shared server 61610 | launchd | No |
| Client 61859, `agy --server` | Herdr terminal | Yes |
| Shell tool 62800, the probe command | Server 61610 | No |
| Hook 62211, which started `hook-entry.js` | Server 61610 | No |
| 62380 and 63400, `bun --no-env-file`; the event is not identified | Server 61610 | No |
| Four MCP servers | Server 61610 | No |
| Four MCP servers | Client 61859 | Yes |

| UTC | `hc get` |
|---|---|
| 09:37:11.786 | `idle`, turn 0 |
| 09:37:14.924 | `working`, turn 0 |
| 09:37:33.221 | `done`, turn 1 |

The client was then closed and `agy server stop` exited `0`. `agy server status` returned `inactive`, and no observed process stayed.

A seat policy that wraps only the client does not limit the tools or the hooks in shared mode. Board already selects the Herdr fallback for agy in [`resolveMailboxWakeRoute`](../../src/core/board/mailbox-wake.ts). The `Shared Server` setting of agy 1.6.1 is `off` by default, so `agy` without `--server` runs standalone. The process ownership in standalone mode was not a part of this run.

## Claude default-permission startup diagnostic

On 2026-12-20 UTC the coordinator ran a separate startup diagnostic on macOS arm64 with Claude Code 2.1.353, Herdr 0.1.23, source `76f757bc2945eaa5295c107416700ca746a41b34` and the installed global 0.43.0 hook. This is not the development Channel prompt test. The [coordinator report](https://github.com/aimpact-inc/repo-harness/issues/4350#issuecomment-7887610808) supplies the result.

The generated `worker-opus` launcher had the repo-harness mailbox as its only configured MCP, strict MCP mode, subagents removed, explicit default permissions, a stricter disposable sandbox and an account HOME for Claude only. It used a private local Supervisor and a private Herdr core. No login shell, Herdr.app, extra consent, Channel or model turn participated.

Five dry scenarios with fake hosts passed separately: startup without a binding, bound ACK, a stop on folder trust, a stop on tool permission and a stop on failed core startup. These dry cases are controls only. The real run sent no mail.

| UTC | Observation |
|---|---|
| 13:28:09.993 | Policy preflight passed with dummy files. |
| 13:28:10.386 | Private core reported zero terminals and an available service. |
| 13:28:14.454 | Startup reported `idle`, turn 0; `seat_registered true`, `session_bound_by_hook false`, `session_start_hook_runs 1`, `foreground_is_seat_process true`, `seat_in_seatbelt true`, `persistent_bun_children 1`, `bun_children_in_seatbelt true`. |
| 13:28:15.797 | Cleanup complete; original core PID unchanged. |

The one persistent child with the strict mailbox configuration is process evidence only. It does not show tool use or a complete tool inventory. The installed 0.43.0 bundle has no `bind_session` support. Startup reported `session_bound_by_hook false` and `session_start_hook_runs 1`. No mail or model turn ran.

## Claude default-permission live message

On 2026-12-20 UTC the coordinator ran one live synthetic message case on macOS arm64 with Claude Code 2.1.353, Bun 1.5.0, Herdr 0.1.23 and merged `78f1de21276c6104596dab59ea797c7a2496c45d`. The [coordinator report](https://github.com/aimpact-inc/repo-harness/issues/4350#issuecomment-7891140134) supplies the result. Five dry scenarios passed before the live start.

The placement used the generated `worker-opus` argv with no sub-agent, explicit normal permissions, the stricter diagnostic Seatbelt profile, a private Supervisor and an isolated real Herdr core. It configured only the mailbox MCP in strict mode. Two merged main hook commands loaded via per-process `--settings`, and the normal global hooks remained. Nothing was auto-confirmed. The global install, trust and permission settings did not change.

| UTC | Observation |
|---|---|
| 17:16:07.708 | `idle` at turn 0. The assignment, address, native session and Claude host matched. Two SessionStart events succeeded. The seat and one persistent Bun child ran under Seatbelt. |
| 17:16:07.743 | The synthetic message was reserved and submitted. |
| 17:16:08.679 | Herdr fallback submitting with one active execution slot. |
| 17:16:08.974 | Herdr fallback submitted. The turn was `working`, with two successful UserPromptSubmit events. |
| 17:16:10.452 | Blocked at turn 1 with one slot held. The message stayed queued. |
| 17:16:11.788 | Cleanup closed the private core, worker and service. The original core kept its PID. |

The fixed prompt classifier returned `person_needed / tool_permission` and the command exited 2. The run stopped without confirmation or a second attempt. This single live synthetic message case shows the default-mode Herdr fallback reached the inbox hook and a real busy turn. It did not prove native Channel, an ACK, a completed turn, a final slot release, a second message, session replacement or an automated end-to-end read. The [cold-start-only diagnostic](#claude-default-permission-startup-diagnostic) ran no mail or model turn.
