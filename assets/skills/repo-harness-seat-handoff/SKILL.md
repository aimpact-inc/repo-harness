---
name: repo-harness-seat-handoff
description: Save an orchestrator handoff for a checked Supervisor restart. Stop records a request at 32 MiB for Claude and Pi or 4 MiB for Antigravity.
when_to_use: "repo-harness-seat-handoff"
disable-model-invocation: true
---

# repo-harness-seat-handoff

Bot entrypoint. Explicit invoke only, inside the orchestrator seat.
`rh seats handoff` owns the steps and the minimal board-pointer
`handoff.md` template; this skill copies neither.

1. Run `rh seats handoff`. It reads the seat from `REPO_HARNESS_SEAT` and
   `REPO_HARNESS_SEAT_REPOSITORY`, records a request for the current session,
   and prints the steps. The request does not lower the restart
   threshold. Stop records a request at 32 MiB for Claude and Pi or 4 MiB for
   Antigravity. The host manages compaction. Only `startup` and `clear` start
   a new session segment.
2. A non-zero exit resets nothing. Report its `error` and `message` and stop:
   - `seat_identity_missing`: this session was not started by
     `rh seats argv <seat> --repository-id <id>`. Start the seat with
     `repo-harness-orchestrator`.
   - `seat_session_unknown` or `seat_context_unknown`: the SessionStart record or the
     transcript is not readable.
3. Write the minimal board-pointer sections (`## Board pointers`,
   `## Open blockers`, and `## Resume checklist` — without duplicating issue or
   PR board state) and pass the Markdown to `rh seats handoff --write`. It
   prints `HANDOFF-WRITTEN <path> <sha256>`. Send this line to no seat.
   Check your pane and confirm the latest input with `rh seats input-checked`. End the turn. Only the Supervisor
   may restart the orchestrator. It can restart early from 62.5 percent of the
   bound (20 MiB for Claude and Pi, 2.5 MiB for Antigravity). At the cap it
   needs an open Stop request. It checks the live binding, an ended turn at
   `idle`, a free slot, no queued or acknowledged-but-unprocessed mail, and
   the latest input confirmation with no pending input or open interaction.
   An open `rh ask` question also blocks an early restart. Missing or stale
   evidence keeps the seat. Codex has no automatic restart. On restart, read
   `handoff.md`, run `rh seats ack-reset <request-id>`, then check git and gh.
