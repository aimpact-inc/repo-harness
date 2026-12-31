# The PM runs its turns through OAR and the user's Pi

RH uses the TypeScript package [`@botiverse/oar`](https://github.com/botiverse/oar) to run the turns of the PM Bot on Claude, Codex and Antigravity. For Pi, RH starts the `pi` that the user installed, through its own RPC mode. Later, RH takes the messenger adapters of [Mingle](https://github.com/earayu/Mingle), and the owner selects the chat apps in which to talk to the same Bot.

The owner decided this on 2026-12-31. This plan gives the harness layer for step 1 of [The PM replaces the orchestrator](20261231-2110-pm-replaces-orchestrator.prd.md), and adds the messenger entrance after step 2. That plan owns the Bot, its context, its mail and its tools. This document contains no implementation.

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
| Codex 0.180.0 | **Not proven** | The session opened, but the account had no quota until 2027-01-06. No PM tool call was made. |

OAR was also built into one file of 2.75 MB, without its optional packages. Claude passed both turns from that file in a directory without `node_modules`. Codex and Antigravity were not run from it.

Not tested: Windows, Linux, the packaged Desktop app, a long turn, stop, and a crash during a turn. OAR declares Node 24 or later and does not declare support for Bun.

## Design

### Boundary

| RH owns | OAR owns |
| --- | --- |
| Bot identity, project configuration, composed context, message queue, mail, PM tools, turn records, and the small Pi RPC client | For Claude, Codex and Antigravity: start and stop of the harness, the native protocol, resume, the event stream, the model list |

- One module, `src/effects/operator/pm-harness.ts`, is the only one that uses OAR or the Pi RPC client. It takes the harness, the model, the composed context and the PM tool server. It returns the reply and the result of one turn. No other module knows OAR types.
- This layer runs PM turns only. Workers stay in `hc` terminals, where the user can see them and take over.
- RH gives the harness one message at a time. RH does not use the input queue of OAR or Pi, because the durable queue of RH is the only one.
- RH keeps the native session ID as an optimization. If resume fails, RH opens a new session with the composed context.
- The environment chat, the architecture steward and the architecture documents keep the current Claude driver and their own tool rules. This plan does not change them.

### Permissions

The PM uses the defaults of OAR, and the normal configuration of the user's Pi. RH adds no tool list, sandbox or command filter. The PM instructions say that workers write the code, and RH does not enforce this.

The owner approved this exact change for Claude Code on 2026-12-31:

| | Now | After |
| --- | --- | --- |
| Flags | `--tools "" --permission-mode dontAsk`, and an allow list with the PM tools only | `--dangerously-skip-permissions` |
| User configuration | Excluded | Loaded, with the user's instructions, hooks and MCP servers |

Codex runs with `danger-full-access`, and Antigravity with `--dangerously-skip-permissions`. User configuration is loaded on all four, because Codex and Antigravity cannot exclude it in OAR.

### Harness differences

All differences stay in `pm-harness.ts`:

- **Pi:** RH starts the `pi` on the path of the user with `--mode rpc`. A small extension file (`-e`) registers the PM tool server, and `--append-system-prompt` gives the PM instructions. The npm install and the official binary both work, with the login, models and extensions of the user. RH does not ship or download Pi. If `pi` is missing, Desktop says so and shows the official install command.
  - *Why not OAR for Pi:* OAR requires two Pi packages inside RH, also when it starts the user's `pi`. That is a second copy of Pi, and most of a 227 MB install. If OAR removes this condition, Pi can use OAR too.
- **Antigravity:** It stores the headers of an HTTP tool server as plain text in its conversation database, so OAR refuses a server with a token. RH supplies a small stdio bridge. The bridge gets the address and the token from the session environment, and calls the same PM tool server. The token is valid only while that tool server runs.

### Result of a turn

| Result | RH turn |
| --- | --- |
| `ended` and completed | `completed` |
| `interrupted`, or `ended` and aborted | `aborted` |
| `rejected` | Not submitted. The next configured harness can run. |
| `ended` and failed because of quota, with no tool activity in the event stream | No effect occurred. The next configured harness can run. |
| Any other failure, or a lost process | `failed`, with an unknown effect. The next turn checks the real state before it acts. |

The first column uses the words of OAR. The Pi client returns the same results from the RPC events.

The fourth row is a correction to the PM plan. That plan permits another harness only before a turn is submitted. The Codex probe showed that a quota limit is reported only after submission. Without this row, an empty Codex account stops the PM although no work was done.

### Dependency

- Pin the exact version of OAR. It published 25 versions in December. Update it in a separate pull request, and run the probes of the four harnesses again.
- OAR is a development dependency. The release builds it into one file in `dist/`, as RH already does for the hook entry, and leaves out its optional packages (Pi and Bottega). As a normal dependency, each user would install those packages, because npm and Bun install optional packages by default. Include the Apache-2.0 license and notice of OAR.

## Messenger entrance

This starts after step 2 of the PM plan, because it needs the durable message queue and a Bot that runs without Desktop.

RH takes all ten chat apps that Mingle supports. For each project, the owner selects none, one or more of them in Desktop. RH connects only the selected apps and has no default.

| Chat app | How the owner connects it | How RH knows the owner |
| --- | --- | --- |
| Feishu, WeChat | Scan a QR code | The person who scanned |
| DingTalk, WeCom | Scan a QR code | One-time code |
| QQ | Enter the app ID and secret | One-time code |
| Slack, Telegram | Enter the token | One-time code |
| Discord | Enter the token | The owner of the Discord app, or a one-time code |
| iMessage | Allow access on this Mac (macOS only) | The conversation of the owner with themself |
| GitHub | Enter a token of a separate GitHub account for the Bot | The GitHub login that the owner enters |

**What we take.** Mingle is an application and is not published as a library, so copy the source. The adapter layer does not import the core or the store of Mingle: the contract (`channel.ts`, `mention.ts`), the connection state (`link.ts`), and the ten adapters. Keep the MIT notice of Mingle. The DingTalk adapter also contains code from `dsh-im`, which needs its own MIT notice.

Nine adapters passed their own tests under Bun. For iMessage, 22 tests passed and one failed with a disk error while the test wrote its own database; find the cause before release. All these tests use simulated servers. No real chat account was used.

**What we do not take.** Mingle's agent runtime, store, memory, group listening and contact system. RH has its own sources for the first three, and the PM is not a member of a group chat.

**What we change in the copied code**

- *Store first, confirm second.* RH must store a message before it confirms it to the platform, or a failed write loses the message. The Telegram, WeChat, Slack and DingTalk adapters confirm first. Check the other adapters for the same fault.
- *Names and registrations.* The adapters send the name `Mingle` to the platforms, and the GitHub adapter contains the OAuth app of Mingle. Use the name of RH. Do not use the OAuth app of Mingle; the owner enters a token instead.
- *QQ.* The QR code connection needs `@tencent-connect/qqbot-connector`, which npm lists as `UNLICENSED`. Do not ship it. The adapter also accepts the app ID and secret, which do not need this package.
- *SDKs.* Feishu, DingTalk, WeCom and QQ use an SDK with an MIT license. Build them into the release file, as for OAR, and load an SDK only when its app is selected.

**How it works**

- A messenger is another entrance to the same project PM Bot. It adds no second Bot and no second history. All selected apps and Desktop show the same conversation. An answer goes to the app that asked.
- Each project uses its own bot account in each app. The account therefore identifies the project, and a message cannot reach the wrong project. WeChat and iMessage use the personal account of the owner. If the platform permits only one connection for that account, only one project can use it, and Desktop says so.
- The Bot answers only the owner, and only in a direct chat. This check is necessary, because the PM can run any command on the computer and anyone can find a public bot.
- GitHub has no direct chat. There the Bot answers only when the owner mentions it in an issue or pull request of the project repository. Desktop warns that every reader of the repository can see the answer. The token has the `notifications` and `repo` scopes.
- The platform message ID is the request identity, so a repeated delivery does not make a second request.
- One turn shows as one message that RH updates in place where the app permits it. In other apps, RH sends only the final answer.
- If the result of a send is `uncertain`, RH does not send again by itself.
- Tokens go in the existing secret storage of the notification channels, separately for each project and app.
- After a stop, RH reads what the platform still has. Some platforms do not keep messages for a bot that is offline. Desktop shows this limit for each app.

## Order

Each slice is one pull request.

| Slice | Change | Done when |
| --- | --- | --- |
| A. Harness layer | Add OAR, the Pi RPC client and `pm-harness.ts`. The PM chat opens its sessions through it. Remove `pmChatClaudeLaunchArgs`. | The two-turn probe passes on all four harnesses from the built file, Codex included. Pi passes with the npm install and with the binary. The PM chat works in the packaged Desktop app. |
| B. Project choice | Each project names a default harness and model, and others in order. Desktop shows the models that each harness reports. | The owner changes the PM of one project from Claude to Pi. The next turn runs on Pi, and other projects do not change. |
| C. Messenger, first part | After step 2 of the PM plan: the contract, the selection page in Desktop, the owner check, and the apps that need no SDK: Telegram, Slack, Discord, WeChat, GitHub and iMessage. | The acceptance below passes for each app. |
| D. Messenger, second part | Feishu, DingTalk, WeCom and QQ. | The acceptance below passes for each app. |

Acceptance for each app, with a real account: with Desktop closed, the owner sends a request from the app and gets the answer. A message sent during a turn is answered once. A message that the platform delivers twice is answered once. A stranger gets no turn. An app shows in the selection page only after it passes. The messenger work is complete when all ten show.

Slice A completes the harness part of step 1. Context composition, mail and `trackedIssues` stay in that step.

## Verification

- Extend the existing boundary tests of the PM chat with a simulated harness: each row of the result table, a failed resume, and a harness that does not start.
- Keep the two-turn probe as a script that a person starts. It uses real accounts, so CI does not run it.
- Run the affected tests, `bun run check:type`, `bun run check:state-boundaries` and `bun run check:cli-manifest`.

## Risks

| Risk | Response |
| --- | --- |
| Codex is not proven. | Slice A does not close before the probe passes on Codex. |
| OAR does not declare support for Bun. | The probes run on Bun for each update of the version. If a harness fails only on Bun, report it upstream and keep the previous version. |
| Ten chat apps change their interfaces, and RH maintains the copies. | One contract, and one directory for each app. A fault in one app does not stop the others or the PM. Record the Mingle commit of each copy, to compare it with later versions. |
| OAR changes quickly. | Exact version, one importing module. |
| RH maintains the Pi client. | It uses the documented RPC mode of Pi, and one module owns it. Run the probe when the Pi version changes. |
| Two Claude drivers exist after slice A. | Accepted. The other three uses need rules that the PM does not have. |

To go back, revert the squash commit of the slice. The project facts do not depend on a harness, so no data is lost. Messages that the queue already accepted stay in the queue.

## Not in this plan

- OAR for workers, for reviews or for the environment chat.
- `oar-rs`, or harnesses other than the four.
- Group chats, or users other than the owner.
- Chat apps that Mingle does not support.
