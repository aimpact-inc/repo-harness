# Design Brief: Software Factory

> **Slug**: software-factory
> **Owner**: repository owner
> **Date**: 2027-01-01
> **Baseline commit**: `4cfef31607d25a95b563dc74038def9b5a4352a5`
> **PRD**: [20270101-1420-software-factory.prd.md](20270101-1420-software-factory.prd.md)

## Purpose & Audience

- Page/surface: a second view of Progress in Repo Harness Desktop, with two levels: Campus (all repositories) and Line (one repository).
- Primary audience: the owner of several repositories on one machine.
- Job to be done: see where work moves, stops or waits, now and earlier today.

## UX Feature Guard

- Requested outcome: a playback of the software factory that makes parallel work in several repositories visible.
- Frozen behavior / rules that must not change: the PRD lists them under Hard Constraints.
- Requested action: look, play, drag, zoom, follow, open.
- Exact payload acted on (if none, write `N/A`): N/A. The page writes nothing.
- Forbidden extras / non-goals: the PRD lists them under Non-goals.

### Role-aware User-visible Concept Boundary

- Audience / role for this surface: owner.
- Allowed visible concepts: repository, PM, agent name, issue and pull request number, stage, time, "needs you", merged, no data.
- Required outcome/recovery concepts that must stay visible: which repository has no data, since when, and how to start the Supervisor.
- Backstage-only concepts that must never appear as user-visible: assignment, session or thread ids, hc addresses, event ids, lease, observer, claim, seat.
- Role-gated exceptions, or `none`: none.
- Authority for each exception, or `N/A`: N/A.

### Authority & Reuse Map

| Responsibility / datum | Existing authority or reuse target | Decision (reuse / extend / new) | New-surface justification |
|------------------------|------------------------------------|---------------------------------|---------------------------|
| Event store | Supervisor SQLite, `src/effects/board/mailbox-store.ts` | extend | No store has the history |
| Owner waits | `BbsWaitV1`, `src/core/board/bbs/contract.ts` | reuse | |
| Merges and pull request state | `src/effects/dev-activity/collector.ts` | reuse | |
| State at time `t` | none | new, in `src/core/` | Two views and live need the same rule |
| Page place | Progress, `desktop/app/features/board/BoardPage.tsx` | extend | |
| Selected repository | `desktop/app/shell/repository.ts` | reuse | |
| Agent names and colors | `WorkerTile`, `desktop/app/components/WorkerTile.tsx` | reuse | |
| Answer to a question | Bot chat | reuse; open it only | |
| Cast pictures | Git history at `afb8c5fc3`, see the PRD | restore | The owner asked to keep them |

### Observable & Copy Contract

- Happy/loading/empty states that can actually occur: work moves; first read not complete; no event today; repository registered but idle.
- Invalid/unavailable state: the factory or the line is dark, says 「这段时间没有数据」, and names the interval, only when all its sources are missing. When one source is missing, the known facts stay and only that state says 「测试状态未知」 or the same for its source. With no Supervisor, the page says so and shows `rh board supervisor`.
- Machine-readable output contract, if any: the read-only event route and command of the PRD.
- Canonical copy source / sync sites: `desktop/app/i18n/`, in Chinese and English.
- Fail-loud rule: a failed event read shows its reason. The page does not build events from other state.

| Stage | Chinese | English |
| --- | --- | --- |
| Request | 需求 | Request |
| Build | 制造 | Build |
| Test | 测试 | Test |
| Review | 审查 | Review |
| Needs you | 等你 | Needs you |
| Merged | 出厂（已合并） | Merged |

### BDD Acceptance Scenarios

- `UX-software-factory-P1`: Given three repositories with work, when the owner opens the Campus, then each task has one character on a tile in the color of its repository, and the counter says 3.
- `UX-software-factory-P2`: Given a question for the owner, when the owner presses the item, then the same question opens in Bot chat.
- `UX-software-factory-P3`: Given the Campus at 14:06, when the owner opens one factory, then the Line opens at 14:06.
- `UX-software-factory-N1`: Given an item that waits, when the owner looks at every view and panel, then there is no answer, approve, merge or dispatch control, and no backstage word of the list above.
- `UX-software-factory-N2`: Given a merged pull request, when the rocket starts, then no text says released or deployed.
- `UX-software-factory-N3`: Given a failed check and no new work, when the owner looks at the card, then it is red in Test, and no character builds it.
- `UX-software-factory-F2`: Given a repository whose check reads fail only, when the page updates, then its workers and waits stay, and the check state says unknown.
- `UX-software-factory-F1`: Given one repository for which all reads fail, when the page updates, then only this factory is dark and says why, and no character there works or sleeps.

## Reference Sources (what to learn / what to avoid)

The approved mockup is [software-factory.html](../design/operator-console/mockups/software-factory.html). It has sample data and runs in a browser without a build. It shows intent. Where the mockup and the PRD disagree, the PRD wins. Known differences: the mockup says 出廠 without 已合併, it has no returned review, it moves a failed item to Build at once, its characters start at the assignment, and its copy is Traditional Chinese. The PRD lists the five community references under Adjacent Patterns.

## Color

- Palette: the Paper and Ink tokens in [`tokens.json`](../design/operator-console/design-system/tokens.json). The Campus is a night scene in both themes.
- Usage rules:
  - A repository has one color in all views: roof, track, tile, crate and tag.
  - Orange with words means "needs you". Red with words means a failed check or a returned review. Green with words means merged.
  - Color is never the only sign. The name of the repository is always in text. With more than 8 repositories, colors look similar.

## Typography

- Typeface(s): the fonts of the app.
- Scale / weights: text in the Campus stays at 12 px or more at the scale that shows everything. The list, the log and the controls do not zoom.
- Language-specific notes: test the labels in Chinese and English.

## Layout

- Grid / breakpoints: desktop only, from the app minimum of 920 × 620.
- Campus: the picture fills the page. The repository list is top right, the last events are bottom right, and the scale controls are bottom left. Full screen hides the navigation.
- Line: the agents stand on top of the board. Six columns are under one conveyor belt.
- The timeline is at the same place in both views.
- Key components and hierarchy: needs you, then stuck or no data, then moving work, then finished work.

## Motion

- Trigger -> effect pairs:
  - A stage changes: the crate travels the track, or the card moves to the next column with its character.
  - A check fails or a review returns the work: the bug or a red mark appears, and the item stays.
  - New work starts after that: the item goes back to Build with its character.
  - An item waits: a slow ring at the headquarters and a sign at the worker.
  - A merge: a rocket in the color of the repository starts.
- Duration / easing: one second for a card. A track takes about two seconds at speed 1.
- What must stay static: paused playback, unknown state, and everything with reduced motion. With reduced motion, a stage change is a cut, and the timeline still works.
- No motion runs without an event or a live state. Smoke means that work is open in this repository.

## Anti-patterns

- A character that works while its state is unknown, or from an assignment alone.
- A percent or a progress bar for a task.
- One character for three parallel tasks of the same agent.
- A fixed number of rooms, desks or floors.
- Blurred pixels from a fractional scale.
- A count that leaves out repositories without data and does not say so.
- A notice on the picture that is not also in text.

## Confirmation Checklist

The owner approved the direction in the local session on 2027-01-01: playback only, our cast, Campus for several repositories, Line for one repository, no handoff graph, no old side view, and no mobile version. The details that this brief adds are open to correction in the review of this pull request.

## Preview Attachment

[software-factory.html](../design/operator-console/mockups/software-factory.html)
