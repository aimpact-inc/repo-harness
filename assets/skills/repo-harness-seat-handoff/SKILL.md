---
name: repo-harness-seat-handoff
description: Save the orchestrator handoff or reset the advisor seat (project switch, long break) through the minimal board-pointer handoff. The orchestrator uses no peer reset. Its Stop hook records a nonblocking open request once at the transcript cap (32 MiB on Claude and Pi, 4 MiB on Antigravity) and continues in its session. No automatic restart follows (no proactive compact). The advisor resets through the peer handoff at the same bound.
when_to_use: "repo-harness-seat-handoff"
disable-model-invocation: true
---

# repo-harness-seat-handoff

Bot entrypoint. Explicit invoke only, inside the orchestrator or advisor seat.
`rh seats handoff` owns the steps and the minimal board-pointer
`handoff.md` template; this skill copies neither.

1. Run `rh seats handoff`. It reads the seat from `REPO_HARNESS_SEAT` and
   `REPO_HARNESS_SEAT_REPOSITORY`, records a reset request for the current session,
   and prints the steps of that seat. For the orchestrator, the request is
   save-only. The steps tell it to save `handoff.md` and do not reset the seat. For
   the advisor, the steps start the peer reset. Stop triggers reset strictly at the
   host `transcript_bytes` bound. The bound is 32 MiB on Claude and Pi and 4 MiB on
   Antigravity, with zero proactive `compact`. `SEAT_SESSION_SOURCES` accepts only
   `startup` and `clear`. The request lowers no size threshold.
2. A non-zero exit resets nothing. Report its `error` and `message` and stop:
   - `seat_identity_missing`: this session was not started by
     `rh seats argv <seat> --repository-id <id>`. Start the seat with
     `repo-harness-orchestrator` or `repo-harness-advisor`.
   - `seat_session_unknown` or `seat_context_unknown`: the SessionStart record or the
     transcript is not readable.
3. Fill the minimal board-pointer sections in `handoff.md` (`## Board pointers`,
   `## Open blockers`, and `## Resume checklist` — without duplicating issue or
   PR board state). For the advisor, follow the printed peer-reset steps in order
   and end your turn. The peer seat runs `rh seats reset` to check the handoff
   (an open request blocks `advisor-timer` while a live claim PID holds the
   reset lock without a transcript mismatch, or when unclaimed with
   `transcript_bytes` at the host bound, matching `transcript_path`, and age
   `<= 20` minutes), carries out the action (`/clear` on Claude, `/new` on Pi, or
   `/exit` + relaunch on Antigravity), and sends the resume prompt.
4. For the orchestrator, pass the Markdown to `rh seats handoff --write`. It
   writes the handoff and prints `HANDOFF-WRITTEN <path> <sha256>`. Send this
   line to no seat. Do not ask the advisor for a peer reset or send
   `RESET-REQUEST` to it. The orchestrator continues in its session under native
   context management. No automatic restart follows. Continue on the next prompt
   or wake.

After a mailbox ran in this home, an unbound advisor cannot check execution
slots: `rh seats reset` from the advisor toward the orchestrator, including
`--no-reset`, is refused with `requester_held` and `nothing_sent` before any
side effect. The advisor's own handoff to the orchestrator still works.
