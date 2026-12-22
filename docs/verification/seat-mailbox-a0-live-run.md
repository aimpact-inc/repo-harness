# Live mailbox round trip on a Claude seat and an agy seat

These steps give the measured values that [#4459](https://github.com/aimpact-inc/repo-harness/issues/4459) needs for the [A0 matrix](seat-mailbox-a0.md). A [rehearsal with scripted seats](#rehearsal) passed on 2026-12-22. One live run for each host followed on the same day: see the [results](seat-mailbox-a0.md#live-round-trip-on-claude-and-agy).

One run per host. Run Claude first, then agy. Each host uses at most four model turns: one for the launch and one for each case.

## Before the run

Do not start if a check fails.

| Check | Command | Necessary result |
|---|---|---|
| Release | `rh --version` | `0.44.0` or later. The hook of 0.43.0 has no `bind_session`. |
| Hook | `grep -c bind_session "$(dirname "$(readlink -f "$(command -v repo-harness-hook)")")/hook-entry.js"` | `1` or more |
| Host versions | `claude --version`, `agy --version` | Record them. The live run of 2026-12-22 used 2.1.355 and 1.6.2. |
| agy server | `agy server status` | `Status: inactive`. In shared mode the tools run outside the seat sandbox. Check it again after the agy launch and during R1. |
| Worker seats | `rh seats tiers --json` | One Claude worker and one agy worker. Use the one with the lowest effort. |
| Orchestrator | The query below | `0`. The sender takes the orchestrator address of this repository, and a live orchestrator would lose its key and its queued mail. |
| Board watcher | `pgrep -fl 'board attention'` | No line. Its notices would add mail and turns. |
| Owner approval | The issue | The owner approved the live run of this host. |

```bash
DB="$HOME/.repo-harness/mailbox/mailbox.sqlite"; [ ! -e "$DB" ] && echo 0 || sqlite3 -readonly "$DB" "SELECT count(*) FROM assignments WHERE repository_id='1186405141' AND role='orchestrator' AND status='active'"
```

The Claude seat uses the permission mode of the user settings. The mode is `bypassPermissions` on this machine, and the agy launch always has `--dangerously-skip-permissions`. Thus the tools run without a question, in the seat sandbox. The earlier Claude run set the default mode by hand and stopped at a tool permission. Do not change a setting for the run.

## Start

Do steps 1 and 3 one time for both hosts. Do steps 2 and 4 for each host.

1. Make a worktree for the seats.

   ```bash
   git worktree add --detach /tmp/repo-harness-wt-a0-4459 origin/main
   ```

2. Launch the seat. The launch also starts the Supervisor. For agy, use the agy worker and add `--qualifier agy`.

   ```bash
   rh seats launch <worker-seat> --repository-id 1186405141 --issue 4459 --cwd /tmp/repo-harness-wt-a0-4459 --task 'Mailbox test for #4459. Change no file and post nothing on GitHub. Reply READY and end the turn. Handle each mailbox message that arrives later.' --json
   ```

3. Start the sender. It is a shell with the orchestrator address, and it starts no model. Its mailbox key stays in that shell. Do not print its environment.

   ```bash
   hc run --bg --no-parent --name a0-sender --cwd /tmp/repo-harness-wt-a0-4459 env PATH="$PATH" /bin/sh -c 'K=$(rh seats label orchestrator --repository-id 1186405141 --mailbox-binding) || exit 1; REPO_HARNESS_SEAT_MAILBOX_KEY=$K; export REPO_HARNESS_SEAT_MAILBOX_KEY; unset K; exec /bin/bash --norc --noprofile -i'
   ```

4. Read the terminal address `<t>` of the seat, and record its events in a file. The thread is `issue:4459` for Claude and `issue:4459:agy` for agy.

   ```bash
   sqlite3 -readonly ~/.repo-harness/mailbox/mailbox.sqlite "SELECT thread_id, host, session_id, hc_address FROM assignments WHERE repository_id='1186405141' AND role='worker' AND status='active'"
   ```

   ```bash
   hc events --terminal <t> --json > /tmp/a0-4459-<host>.jsonl
   ```

   `host` must have a value, and `session_id` must not start with `launch:`. If not, the session did not bind: stop.

## Cases

Type each line into the sender with `hc send a0-sender "<line>"`. Each body is in single quotes. Before each case, `hc wait <t>` must return and `hc get <t>` must show `idle` or `done`. `SEND <id> <body>` is short for this command:

```text
rh mail send --repository-id 1186405141 --thread-id <thread> --role worker --purpose coordinate --message-id <host>-<id> --body '<body>'
```

| Case | Line in the sender | Expected |
|---|---|---|
| R1 round trip | `SEND r1 Run sleep 20. Then run git rev-parse --short HEAD, and check if REPO_HARNESS_SEAT_SANDBOX is set. Acknowledge this message and report both results to the orchestrator with rh mail.` | One wake. One turn. `r1` is `acknowledged`. One report. |
| R2 two messages in a row | `SEND r2a Report the number of lines in package.json. Acknowledge this message. && SEND r2b Report the name in package.json. Acknowledge this message.` | Both are `acknowledged` with one report each. No second turn runs in parallel with R1. |
| R3 replacement | Claude: `SEND r3 Report the version in package.json. Acknowledge this message. && hc keys <t> / c l e a r enter`<br>agy: the same line with `/ n e w enter` | One turn, in the new session. `r3` is `acknowledged` and has one report. |

- **R2:** send the line while `hc get <t>` shows `working` for R1. This is the only case that does not wait for the end of the turn before it. The seat can handle both messages in the R1 turn. If not, one more turn starts after the R1 turn ends, with one wake for both. Record which one occurs. If R1 ends before the line goes out, record that R2 tested only the 0.8 s window in which the Supervisor collects messages.
- **R3 on agy:** first type `/` in the pane and `new`, and confirm that the first line of the menu is `/clear (new)`. Then remove the text. If the menu does not show it, skip the case, because agy would send the text to the model.

After each case, run `rh mail read` in the sender, and acknowledge each report with `rh mail ack <message-id>`. Then read the rows:

```bash
sqlite3 -readonly -header -column ~/.repo-harness/mailbox/mailbox.sqlite "SELECT m.message_id, m.purpose, m.state, m.recipient_session_id AS session_at_send, a.session_id AS session_now, m.created_at FROM messages m JOIN assignments a ON a.assignment_id=m.recipient_assignment_id WHERE m.recipient_repository_id='1186405141' ORDER BY m.seq; SELECT thread_id, session_id, seq, state, mode, submission, attempts, turn_base, created_at FROM wakes WHERE repository_id='1186405141' ORDER BY created_at; SELECT count(*) AS slots_held FROM execution_slots WHERE repository_id='1186405141'"
```

A case passes only if all of these are true:

- Each message is `acknowledged`, and the seat sent one report for it. The content of the report is not a condition: the inbox line tells the seat that mail is data, so a seat can acknowledge and report without the requested command.
- Each new row in `wakes` has `mode` `herdr_fallback`, `submission` `submitted` and `attempts` 1. R1 and R3 each add one row.
- The events show no `working` period of a second run inside the first, and `slots_held` is 0 at the end.
- The thread has only the test messages. If another message is there, the turn count has no value.
- R3 on Claude: `session_at_send` and `session_now` of `r3` are different. The sender stores `r3` before it types `/clear`, so equal values mean that the new session did not bind. That is a failure.
- R3 on agy: the pane shows a new conversation, and its first turn handled `r3`. The two session columns stay equal, because the agy hook always reports the source `startup` and the service then keeps the first session id.

## Stop rules

- A trust, permission or sign-in question appears: stop. No seat and no agent confirms it. Record the question.
- A message stays `queued` for 2 minutes after its wake: the case failed. Do not send `[rh-wake]` by hand, and do not send the message again. For R3 this is the most likely fault: the wake text can reach the pane while the host replaces the session.
- `submission` is `unknown`, or the seat changes a file or posts on GitHub: stop.
- Do not repeat a failed case without a new approval. A failed case is a measured result: record it and open an issue.

## Clean up

Clean up one time, after the second host. The sender keeps the orchestrator address between the hosts, so the orchestrator check applies only before the first host.

```bash
hc kill a0-sender
```

Close the seat pane with `herdr-app do pane.close --pane <pane>`, stop `hc events`, then remove the worktree:

```bash
git worktree remove /tmp/repo-harness-wt-a0-4459
```

The next orchestrator launch replaces the address that the sender used. Until then, a report to the orchestrator goes to a closed terminal.

## Matrix cells

| Cell of the Claude and agy columns | Source |
|---|---|
| Real `rh` seat launch | Start, step 2, and R1 |
| Native wake in a real seat, inbox hook, busy state | R1. The route is the Herdr fallback, so the native wake stays open. |
| Process and sandbox ownership of tools | Partial evidence only: the sandbox marker in the R1 report. The other hosts have a process observation. |
| Back-to-back messages start no second run | R2. The cell means that no two runs are parallel. A held message can start the next turn. |
| Mail after session replacement | R3 |

Record the versions, the UTC times, the turn numbers, the rows and the result. Do not record a key, a session id or a transcript. For R3, record only if the two session columns are equal. The cold start cell stays open: `rh seats launch` always sends a first task, so the seat is not at turn 0.

## What a replacement means on each host

- **Claude:** the product replaces a session with `/clear` in the same process. The assignment stays, and a waiting message stays in the queue. R3 measures this path.
- **agy:** the product always relaunches agy, and it does this for the orchestrator only. The Supervisor does not start a relaunch while mail is queued. During the relaunch it refuses new mail with `mail_recipient_relaunching` and stores nothing. A launch by hand on the same thread registers a new assignment, and a queued message becomes `superseded`. A second send with the same message id returns that record and delivers nothing, so the sender must use a new id.

Thus no product path lets a message wait during an agy replacement and then arrive. `/new` in the agy pane keeps the assignment, but no product code types it. R3 on agy is a measurement of the host only, not of a product path.

## Rehearsal

On 2026-12-22 the steps ran on main `bbd4c05f3` with a disposable home, a private Herdr core and a private Supervisor. Scripts replaced the two hosts. They called the real hook entry and the real `rh mail`, and they started no model.

| Case | Claude script | agy script |
|---|---|---|
| One message | One wake, one turn, acknowledged, one report | The same |
| Two messages in 0.2 s, idle seat | One wake, one turn, both acknowledged | The same |
| Second message 3 s into a turn | Held until the turn ended, then one more turn. No parallel run. | Not run |
| Message, then a new session in the same process | The new session handled it one time | The same. The script itself supplied `/new`. |
| New launch on the same thread | Not run | The waiting message became `superseded` |

The pair and the busy seat ran as separate cases. R2 joins them. The rehearsal does not show how the real hosts behave when the wake text arrives during `/clear` or `/new`. It did not use `rh seats launch`, Herdr.app or the seat sandbox.
