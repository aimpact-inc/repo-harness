# Known gaps

This file holds review data. It is not a fleet role.

The gatekeeper and any code review read this file before review. Find the row for the PR's producer. Run its named checks in addition to the review that the diff's tier selects.

A row adds checks. It never raises or lowers the review tier. A finding from a named check is a normal finding under the current tier. A clean named check does not make a PASS. A row never blocks a merge by itself.

## Producer

The producer is the model or harness in the `Agent:` line of the issue claim for the PR's branch. That claim is the only producer authority. Do not use the commit author, the GitHub account, the PR author, the reviewer or the session record.

Use the model when the claim names it. Otherwise use the harness kind, for example `DeepSeek Harness`, `Claude Code`, `Codex` or `Pi`. Do not make a row for a session id or a writer id. When the claim names no producer, the producer is unknown: run no row checks and add no finding.

## Table

| Producer | Named review check | Evidence (PR/SHA, date) | Last seen | Better since |
| --- | --- | --- | --- | --- |
| gemini-4-neon-xhigh | 1. For each lookup that reuses an existing record or claim, list the fields that make two producers different and read that the lookup compares each one. Trace two seats with the same round, head and verdict.<br>2. For each selection that reads a stored hint of another tool, trace one case where the hint is stale and the live state is correct. | #3912 (2026-12-04): the review record lookup did not compare the reviewer, so the second seat of a dual review posted no row (corrected by #4040).<br>#4210 (2026-12-08): a stale foreign `space.folder` hid the space whose live terminals were all in the target repository (corrected by #4343). | 2026-12-08 | |

## Row rules

- A row needs at least two PRs or SHAs with dates. One PR is not a row.
- Each named check is observable: a command, a grep, a file read or a trace. "Be careful" is not a check.
- `Last seen` is the date of the newest evidence that the gap occurred. A row with no new evidence for 30 days is removed. The Lessons Retro removes it.
- `Better since` is optional. It lists PRs or SHAs where the gap did not recur, or a fix removed it. It does not move `Last seen`.
- The Lessons Retro adds evidence from an entry whose `Missed by` is `independent-review` and whose producer is known. The Lessons Retro section of the development flow owns that feed.
- Models stay advisory. The table never requires a model or a second model family. A repository with one model family keeps the rows for that family. An unavailable model's row adds no executable check and blocks nothing.
- This table is per repository. A downstream repository keeps its own rows. This repository's rows are not policy for another repository.
