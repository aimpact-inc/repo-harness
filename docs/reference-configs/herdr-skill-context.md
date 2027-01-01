---
name: herdr
description: "Control, read, message, open, split, or close herdr-core terminals and Herdr.app panes and tabs, with owner-approved machine direction and verified task binding. Find terminals by task path, then reuse a task reviewer or start a new one."
---

# Herdr

## Resolve the caller context

Check the environment visible to the tool execution process before hc control:

```sh
printenv HC_TERMINAL_ID HC_TERMINAL_SOCKET HC_SCOPE
```

Missing variables do not prove that the user opened the agent outside Herdr. A
tool shell can run through an app-server daemon without the terminal's
environment. Report missing tool context accurately; do not tell the user to
reopen an already identified Herdr terminal merely because `HC_TERMINAL_ID` is
absent.

- With `HC_TERMINAL_ID`, that value is your address. Terminals that you start
  report to you with `hc send $HC_TERMINAL_ID`.
- Without `HC_TERMINAL_ID`, `hc` still reaches the user's core. Start with
  `hc ls --json`. It lists all live terminals of the user, not only yours.
  Read-only discovery does not require prior task ownership.
- List terminals whose working directory matches the task's canonical absolute
  path. Resolve symlinks before comparison. Do not match by basename, name, or
  path prefix. A linked worktree is a separate path.
- Read a candidate's status with `hc get <t>` and its recent screen with
  `hc read <t>` before reuse. Reuse a reviewer only when it belongs to this
  task and meets the requested independence requirement. A matching path or an
  idle agent alone does not authorize repurposing another task's terminal.
- If no suitable reviewer exists, start one at the task path with
  `hc run --bg --no-parent --name <name> --cwd <task path> <template-or-agent> "<task>"`. Record the returned address.
  `--no-parent` keeps the reviewer running when your program ends.
  Do not send input to terminals of another task.
- For a visible pane, use `herdr-app do`. Split right; keep at most three
  panes per tab and create a new tab when full. `herdr-app --skill` gives the
  tab and pane commands. This reviewer topology is authorized by the review
  request; it needs no separate layout approval.
- Use the recorded address for later control. Ask only when the task requires
  a particular existing terminal that discovery cannot identify. Do not
  silently switch delegation runtimes.

Never invent a terminal address, and never stop, restart, or update the user's
hc core. Finding a live terminal does not establish task ownership. Clean up
only the terminals that you started.

## Configure an owner-approved machine direction

A connected machine is an execution resource, not another project PM. Resolve
the source core, destination core, alias, project, purpose (for example test or
self-hosted CI), and the direction the owner requested. Use the installed
manual below and the [machine](https://github.com/herdrdev/herdr-core/blob/v0.1.23/docs/machines.md)
and [trust](https://github.com/herdrdev/herdr-core/blob/v0.1.23/docs/security.md)
references for the RH minimum version, 0.1.23. If the installed version differs,
check its manual before choosing an operation.

- Verify the source core through its configured existing socket or pipe using
  the documented read-only `hello`, `server.status` and `machine.list` API.
  Do not use an automatic CLI probe: hc status or list may start a stopped core.
  If existing-only access cannot be verified, report unknown or obtain the
  owner's authorization for native startup before a manual hc check. The
  machine list shows outbound connections added by that source core. Match the
  owner-selected alias to its destination core ID; a changed or ambiguous ID
  requires clarification. Do not expose the raw target, host, command, session
  or account.
- One-way A → B: configure only A's outbound connection to B. If the connection
  is absent and setup is authorized, use the installed machine-add command
  for the approved SSH target and alias (`hc machine add <approved target> --name <alias>`).
  A test result can return to A over this connection; that is not authority
  for B to start work on A. Do not configure a reverse connection.
- Mutual A ↔ B: configure each requested outgoing direction on its own source
  core. Independently verify both outbound lists and destination identities
  through the authorized connections. One connected row, a remote event or a
  returned result does not prove the reverse direction.
- Do not silently copy/update hc, change SSH credentials or host-key trust,
  start/restart a core, install a CI runner, or use a custom connection command.
  If one of those is needed, obtain the corresponding owner authorization.
  Native sessions separate state, not permissions; a machine connection grants
  local clients the remote account's command, file and terminal access.
- For test/CI-only use, retain the approved project and purpose in the existing
  project decision/work record. Verify the exact remote checkout and requested
  bounded test with its own acceptance and result receipt as a separate action.
  An RH purpose restriction is not an OS sandbox. Do not expand it into generic
  remote worker dispatch or project access.
- `capacity.allowed_machine_aliases` only controls which existing machine
  observations RH publishes. Connected does not establish remote runtime,
  quota, free slots, CI runner readiness, or the permitted direction. Keep
  unreadable and unmeasured facts unknown. Connection loss or missing output
  cannot prove non-execution; reconcile the task and its actual receipt before
  retrying. Removing a machine connection does not stop its remote programs.
- Use the existing owner-global RH configuration for purpose labels, for
  example `"capacity": {"machine_alias":"local","allowed_machine_aliases":["test-box"],"machine_tags":{"local":["worker"],"test-box":["ci","test"]}}`.
  A tag uses the existing safe alias slug grammar; its key must be the local
  alias or an explicitly allowed machine alias. Tags are owner declarations,
  not an observed connection, runtime, capacity or permission. The PM sees
  them separately from the existing capacity observation, including a tagged
  machine absent from the observation (availability remains unknown).
  Preserve the rest of the owner's capacity configuration and do not change
  connections, credentials or execution rights merely because a label says
  `worker`, `ci` or `test`.

The configuration above owns terminal selection. The following manual comes
from the installed hc binary (`hc --skill`).
