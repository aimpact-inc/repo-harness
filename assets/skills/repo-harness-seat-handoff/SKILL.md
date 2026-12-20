---
name: repo-harness-seat-handoff
description: Save an orchestrator handoff for a checked Supervisor restart, or request a peer reset for the advisor. Stop records a request at 32 MiB for Claude and Pi or 4 MiB for Antigravity.
when_to_use: "repo-harness-seat-handoff"
disable-model-invocation: true
---

# repo-harness-seat-handoff

Bot entrypoint. Explicit invoke only, inside the orchestrator or advisor seat.
`rh seats handoff` owns the steps and the minimal board-pointer
`handoff.md` template; this skill copies neither.

1. Run `rh seats handoff`. It reads the seat from `REPO_HARNESS_SEAT` and
   `REPO_HARNESS_SEAT_REPOSITORY`, records a request for the current session,
   and prints the steps for that seat. The request does not lower the restart
   threshold. Stop records a request at 32 MiB for Claude and Pi or 4 MiB for
   Antigravity. The host manages compaction. Only `startup` and `clear` start
   a new session segment.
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
   prints `HANDOFF-WRITTEN <path> <sha256>`. Send this line to no seat. Do not
   ask the advisor for a reset or release. Check your pane and confirm the
   latest input with `rh seats input-checked`. End the turn. Only the Supervisor
   may restart the orchestrator. It can restart early from 62.5 percent of the
   bound (20 MiB for Claude and Pi, 2.5 MiB for Antigravity). At the cap it
   needs an open Stop request. It checks the live binding, an ended turn at
   `idle`, a free slot, no queued or acknowledged-but-unprocessed mail, and
   the latest input confirmation with no pending input or open interaction.
   An open `rh ask` question also blocks an early restart. Missing or stale
   evidence keeps the seat. Codex has no automatic restart. On restart, read
   `handoff.md`, run `rh seats ack-reset <request-id>`, then check git and gh.

After a mailbox ran in this home, an unbound advisor cannot read execution slots.
The reset and release commands for an orchestrator return `requester_held` and
`nothing_sent` before any side effect. The advisor can still request its own reset.
