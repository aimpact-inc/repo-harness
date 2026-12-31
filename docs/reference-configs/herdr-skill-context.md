---
name: herdr
description: "Control, read, message, open, split, or close herdr-core terminals and Herdr.app panes and tabs, including orchestrator seat workflows and restarts. Find terminals by task path, then reuse a task reviewer or start a new one."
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

## Configured machines and collaboration direction

A project PM may use the user's existing herdr-core machine connections for
the project's authorized work. A machine connection is not a project
assignment, a capacity promise, or permission to start a program.

1. Record the owner's requested source machine, destination, local machine
   alias, project scope, purpose and direction before proposing a change.
   Do not infer authority from a similar hostname or from another project's
   connection. The alias belongs to the source core.
2. On the identified source, request its existing setup and machine inventory
   through the authorized setup path. Use the installed `hc --skill` manual
   and the machine command help for its version. `hc machine ls --json` is
   the machine inventory; report the allowed aliases and connection state,
   not credentials or SSH connection details. Reuse a matching verified
   connection. If the inventory is unavailable or ambiguous, say so.
3. If a new connection is needed, ask the owner or the assigned setup worker
   to configure the exact approved direction. Verify the readback on that
   source. For an ordinary existing, owner-approved SSH Host with compatible
   hc already installed, the [Herdr Machines manual for RH’s hc 0.1.23 pin](https://github.com/herdrdev/herdr-core/blob/d21484342a1431b018f41e753b328ad049983649/docs/machines.md#add-a-machine-over-ssh)
   shows this form (placeholders, not an instruction to connect now):

   ```sh
   hc machine add <approved-ssh-host> --name <approved-local-alias>
   hc machine ls --json
   ```

   The example is for the approved source only. Check the installed version
   before using it. Stop if installation, an update, sign-in, a credential,
   or another approval is required; the owner handles that separately.
   Do not automate installation or change access just to make a link work.

**One-way:** a connection initiated on A to B allows the approved project
work from A toward B. Typically B is a testing machine for self-hosted CI
or a bounded test job. B keeps its own programs and files; it may return
the test result or CI receipt through the established project channel.
That return does not authorize B to initiate work on A. Direction is about
who may initiate work, not about one-way network traffic.

**Mutual:** when the owner authorizes both A toward B and B toward A, treat
them as two separately scoped connections. Each source needs its own alias,
approved destination and inventory readback. One connected entry or a
successful result does not prove the reverse connection. Do not establish
the reverse direction implicitly.

RH capacity may observe configured remote aliases in
`capacity.allowed_machine_aliases`. The current remote machine snapshot
reports `runtimes: []` and `free_slots: null`; it does not establish the
remote runtime or free slots. Local RH board seats intentionally exclude
remote seats. Do not book a seat or declare remote dispatch available from
connection visibility alone. Keep the existing project and issue binding,
terminal labels, mailbox and acknowledgment rules. A receipt is evidence
for its named test or job, not permission for a new launch. The PM uses
its existing scoped tools and setup delegation; this reference adds no
shell, machine provisioning or dispatch capability.

The configuration above owns terminal selection. The following manual comes
from the installed hc binary (`hc --skill`).
