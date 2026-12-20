---
name: repo-harness-seat-handoff
description: Reset the current orchestrator or advisor seat on demand (project switch, long break) through the minimal board-pointer handoff. The advisor uses the peer handoff; the orchestrator Stop hook records a request for the checked Supervisor restart (32 MiB on Claude and Pi, 4 MiB on Antigravity, no proactive compact).
when_to_use: "repo-harness-seat-handoff"
disable-model-invocation: true
---

# repo-harness-seat-handoff

Bot entrypoint. Explicit invoke only, inside the orchestrator or advisor seat that
resets. `rh seats handoff` owns the steps and the minimal board-pointer
`handoff.md` template; this skill copies neither.

1. Run `rh seats handoff`. It reads the seat from `REPO_HARNESS_SEAT` and
   `REPO_HARNESS_SEAT_REPOSITORY`, records a reset request for the current session
   (Stop triggers reset strictly at `transcript_bytes >= 32 MiB` with zero
   proactive `compact`, and `SEAT_SESSION_SOURCES` accepts only `startup` and
   `clear`), and prints the steps of that seat. The request lowers no size
   threshold of the Supervisor.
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
   prints `HANDOFF-WRITTEN <path> <sha256>`; send this line to no seat. Do not
   ask the advisor for a peer reset or send `RESET-REQUEST` to it; end your turn
   and let the Supervisor apply the checked restart. The Supervisor may restart
   early from 62.5 percent of the bound (20 MiB on Claude and Pi, 2.5 MiB on
   Antigravity) or hard from the cap only with an open Stop request. It requires
   the current live terminal, a free execution slot, no queued mail, an ended
   turn that rests on `idle`, the current `rh seats input-checked` confirmation
   with pending input `none` and open interaction `none`, and no open `rh ask`
   question for an early restart. An ACK is not handling: a message that is not
   `processed` holds the restart. Missing, stale or unknown evidence holds;
   Codex gets no automatic restart. When no restart follows, continue on the
   next prompt or wake. After a restart, read `handoff.md`, run `rh seats
   ack-reset <request-id>`, check git and gh, and continue.
