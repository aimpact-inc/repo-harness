# The PM runs its turns through OAR and the user's Pi

RH uses the TypeScript OAR package ([@botiverse/oar](https://github.com/botiverse/oar)) and, where needed, a narrow native RPC client for the user's installed Pi to execute turns of a persistent project PM. All OAR-supported harnesses are configuration candidates; the initial verification matrix is Claude, Codex, Pi and Antigravity. A candidate is not an acceptance result.

The owner approved the Supervisor-based vertical route in [#4760](https://github.com/aimpact-inc/repo-harness/issues/4760) on 2027-01-01 HKT. [The PM replaces the orchestrator](20261231-2110-pm-replaces-orchestrator.prd.md) owns the project identity, ADR-0009 local configuration, context, Supervisor SQLite queue, mailbox, tools and acceptance lifecycle. This document specifies only the Brain execution adapter and future entrance boundary; it contains no implementation.

## Why OAR now

RH removed OAR in #4359 and #4361. At that time RH was a CLI, and Claude was the only harness that RH opened by itself. Two facts changed:

- Desktop is now a product, and it has a PM conversation.
- The PM is not limited to Claude. RH would have to write and maintain a session driver for each of the four harnesses. The Claude driver alone is 395 lines (`src/effects/operator/restricted-claude-session.ts`).

## Why the TypeScript version

| | `@botiverse/oar` (TypeScript) | `oar-rs` (Rust) |
| --- | --- | --- |
| Fit | The PM host is TypeScript on Bun and can import it. | RH would need a separate Rust process, a protocol, and a build for each platform. |
| State on 2026-12-31 | 0.161.0. This is the main line. | 0.155.4. It is a port that follows the TypeScript version. |
| Delivery | npm | No crate was found on crates.io. A git tag is necessary. |

The Rust extension of Desktop is not a reason to use `oar-rs`. The PM must continue when Desktop closes, so it does not run there.

## What was tested

These are temporary probes on one Mac, with Bun 1.5.0 and OAR 0.161.0. Each probe used the real `serveHostTools` and the real `read_issue` tool of the PM. Turn 1 gave the Bot a word to remember and asked for the title of an issue. Then the session was closed. Turn 2 resumed it, asked for the word, and asked for the title of a second issue.

| Harness | Result | Condition |
| --- | --- | --- |
| Claude 2.1.358 | Both turns passed | None |
| Pi 1.11.0, npm install of the user | Both turns passed | `pi --mode rpc`, without OAR |
| Pi 1.12.0, official binary for macOS arm64 | Both turns passed | The same code, without OAR and without a Pi package |
| Antigravity 1.6.7 | Both turns passed | The PM tools need a stdio bridge. See below. |
| Codex 0.180.0 | Accepted by the owner | The owner confirmed on 2026-12-31 that Codex passed an earlier acceptance. This probe opened a session but made no tool call, because the account had no quota. |

OAR was also built into one file of 2.75 MB, without its optional packages. Claude passed both turns from that file in a directory without `node_modules`. Codex and Antigravity were not run from it.

Not tested: Windows, Linux, the packaged Desktop app, a long turn, stop, and a crash during a turn. OAR declares Node 24 or later and does not declare support for Bun.

## Design

### Boundary

| RH owns | OAR owns |
| --- | --- |
| Bot identity, project configuration, composed context, message queue, mail, PM tools, turn records, and the small Pi RPC client | For an actually eligible OAR candidate: start and stop of the harness, the native protocol, resume, the event stream, the model list |

- One execution driver, owned by the Supervisor PM turn path, imports OAR or the Pi RPC client. It receives the configured Brain, composed context, project-scoped tools and attempt identity, and reports native events, acknowledgements, reply and outcome. No Desktop lifecycle or separate task store owns the adapter. No other module knows OAR types.
- This layer runs PM turns only. Workers stay in `hc` terminals, where the user can see them and take over.
- RH gives the harness one message at a time. RH does not use the input queue of OAR or Pi, because the durable queue of RH is the only one.
- The PM Bot always starts a fresh authorized execution with current composed context and does not require a native Session ID or native resume. Only a worker-side Thread may retain a verified supported native resume reference for explicit continuation in a new process. Reclaim the Bot execution after durable turn settlement; the Supervisor is deterministic and does not make PM reasoning decisions.
- The environment chat, the architecture steward and the architecture documents keep the current Claude driver and their own tool rules. This plan does not change them.

### Permissions

Use the owner-authorized native harness profile and the user's installed configuration. RH adds no duplicate tool filter, sandbox or shell policy, and does not override a native refusal. The PM instructions define its coordination role; RH's own project actions, secrets, owner approval, review and exact-head CI rules remain independent (P35). Do not infer a permission grant or successful tool call from catalog metadata, startup or a prompt.

The owner recorded these baseline native profiles for the Persistent PM vertical slice on 2026-12-31 (RH records and verifies the actual configured runtime profile; it does not overwrite a user's own native configuration):

| Runtime | Recorded 2026-12-31 baseline profile | User configuration |
| --- | --- | --- |
| Claude Code | `--dangerously-skip-permissions` (replaces `--tools "" --permission-mode dontAsk` and PM-only allowlist) | Loaded (user instructions, hooks and MCP servers) |
| Codex | `danger-full-access` | Loaded |
| Antigravity | `--dangerously-skip-permissions` | Loaded |
| Pi | User's installed `pi --mode rpc` defaults | Loaded |

Interactive native request/decision relay (P39) is an independent follow-up slice, not a prerequisite for the baseline Supervisor PM turns above. Deferring P39 does not grant ask-mode approvals: if a live runtime emits an interactive permission request before a matching relay exists, that specific action stays pending or unavailable while verified non-ask paths remain unblocked. For the P39 follow-up slice (required for ask-mode providers and external messenger channels), relay requests unchanged in meaning and scope to the authorized project owner, correlate request/attempt identity, acknowledgement and cancellation, treat late, duplicated, retired, unacknowledged or unmatched responses as granting nothing, and mark an unverified ask-mode provider as unverified for ask-mode actions. The adapter never manufactures or broadens a grant.

### Harness differences

All differences stay in the single execution driver:

- **Pi:** RH starts the `pi` on the path of the user with `--mode rpc`. A small extension file (`-e`) registers the PM tool server, and `--append-system-prompt` gives the PM instructions. The npm install and the official binary both work, with the login, models and extensions of the user. RH does not ship or download Pi. If `pi` is missing, Desktop says so and shows the official install command.
  - *Why not OAR for Pi:* OAR requires two Pi packages inside RH, also when it starts the user's `pi`. That is a second copy of Pi, and most of a 227 MB install. If OAR removes this condition, Pi can use OAR too.
- **Antigravity:** It stores the headers of an HTTP tool server as plain text in its conversation database, so OAR refuses a server with a token. RH supplies a small stdio bridge. The bridge gets the address and the token from the session environment, and calls the same PM tool server. The token is valid only while that tool server runs.

### Result of a turn

| Result | RH turn |
| --- | --- |
| `ended` and completed | `completed` |
| `interrupted`, or `ended` and aborted | Native turn stopped; external effect remains unresolved unless independent evidence establishes its disposition. |
| `rejected` | Definitively not submitted only when the driver has positive evidence of rejection before invocation; another eligible configured Brain may then run. Otherwise outcome unknown; reconcile. |
| `ended` and failed because of quota | The request stays unresolved; reconcile actual effects and receipts before any further action, including an authorized later attempt. |
| Any other failure, or a lost process | The request stays unresolved; reconcile actual effects and receipts before any further action. |

The first column uses the words of OAR. The Pi client returns the same results from the RPC events.

The Codex probe showed that a quota limit is reported only after submission. An event stream without tool activity does not prove that no effect occurred. RH therefore does not repeat the turn as if nothing had happened: the next harness checks first. This follows the PM plan, and an empty account does not stop the PM.

### Dependency

- Pin the exact version of OAR. It published 25 versions in December. Update it in a separate pull request, and run the probes of the four harnesses again.
- OAR is a development dependency. The release builds it into one file in `dist/`, as RH already does for the hook entry, and leaves out its optional packages (Pi and Bottega). As a normal dependency, each user would install those packages, because npm and Bun install optional packages by default. Include the Apache-2.0 license and notice of OAR.

## Later messenger entrance (optional, outside core)

Do not copy the nine Mingle adapters or their SDKs into RH. An external, independently optional bridge can connect owner-selected channels to the existing authenticated project PM entrance after the local Supervisor lifecycle is accepted. It owns platform-specific connection and reply transport, not PM identity, queue, memory or task state. Exclude GitHub as a chat channel. No channel is enabled by default.

Acceptance is per chosen channel, not a nine-channel shipping requirement: prove direct owner/project binding, stable platform message identity scoped to the channel/account, durable admission before acknowledgement, duplicate delivery handling, native request/decision response correlation, authorized reply routing and unknown-send handling. With Desktop closed, the same Supervisor handles the request, and busy inputs remain queued exactly once. Simulated platform tests do not prove a real account; use only explicitly approved accounts. No real messenger execution is part of this implementation wave.

## Order

The Brain adapter lands with the real Supervisor entry, repo-local config, durable input queue and deterministic service-entry tests, not an isolated Desktop harness PR. First prove the same component is called through the existing Supervisor by Desktop and CLI, and recovers pending requests without a native session. Then separately exercise the exact pinned OAR build and the user's native Pi on eligible, authorized runtimes; prior owner-accepted Codex evidence remains historical, not a fresh exact-version integrated result. No paid provider quota is needed for deterministic tests. Broader provider acceptance and external messenger clients follow independently.

## Verification

- Test the actual Supervisor service entry with a simulated harness: each row of the result table, fresh composed-context PM activation after confirmed process reclamation, interruption between durable result and cleanup, unknown outcome, cancelled/late events, and a harness that does not start. Verify valid/invalid worker-only resume separately. Add interactive authorization-relay fixtures (wrong project/owner, duplicate/late answers, cancellation, missing acknowledgement) with the separate P39 follow-up slice.
- Keep the two-turn probe as a script that a person starts. It uses real accounts, so CI does not run it.
- Run the affected tests, `bun run check:type`, `bun run check:state-boundaries` and `bun run check:cli-manifest`.

## Risks

| Risk | Response |
| --- | --- |
| OAR does not declare support for Bun. | The probes run on Bun for each update of the version. If a harness fails only on Bun, report it upstream and keep the previous version. |
| OAR changes quickly. | Exact version, one importing module. |
| RH maintains the Pi client. | It uses the documented RPC mode of Pi, and one module owns it. Run the probe when the Pi version changes. |
| Non-PM chats retain a separate driver. | Keep their distinct driver until separately justified for replacement. |

To go back, revert the squash commit of the slice. The project facts do not depend on a harness, so no data is lost. Messages that the queue already accepted stay in the queue.

## Not in this plan

- OAR for workers, for reviews or for the environment chat.
- `oar-rs`.
- Universal support claims or generated static provider catalogs. Additional OAR candidates follow the same runtime acceptance.
- Group chats, or users other than the owner.
- In-core messaging SDKs, copied adapters, and a mandatory channel list.
