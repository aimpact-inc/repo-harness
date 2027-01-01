# PRD: Software Factory playback

> **Slug**: software-factory
> **Created**: 2027-01-01 14:20 HKT
> **Updated**: 2027-01-01 14:20 HKT
> **Source Spec**: `docs/spec.md`
> **Tier**: compact
> **Baseline commit**: `4cfef31607d25a95b563dc74038def9b5a4352a5`
> **Parent issue**: none yet
> **Design brief**: [DESIGN-software-factory.md](DESIGN-software-factory.md)

The owner approved the design on 2027-01-01 in a local session. This PRD does not start work. GitHub issues own approval of each slice, claims and order.

## AI Quick-Read Card

- Problem: the owner cannot see work in several repositories at the same time, and cannot see how the work got to its present state.
- Users: the owner of a machine that runs several project PMs and workers.
- Platform: Repo Harness Desktop. No mobile version.
- P0 surface: one day read, and the Line view of one repository with a timeline.
- P1 surface: the Campus view of all repositories.
- Core metric: the view adds zero periodic GitHub requests. It reads one day when the owner opens it.
- Hard constraint: playback only. The page starts, answers and merges nothing.
- Key risk: GitHub shows pull request work. It does not show who works on it or what happens between two events.
- Unknowns: the source of agent names and of closed owner waits; NSH canvas speed.
- Acceptance scenarios: 14, of which 8 are negative.
- Suggested next step: slice 2, the Line view. The Campus waits for recorded worker starts.

## Problem

The former Pixel Office drew the retired process: one room for each parent issue, with an orchestrator, a gatekeeper, a batch and a door. [#4815](https://github.com/aimpact-inc/repo-harness/pull/4815) removed it, and decision D15 of the operator console brief (`docs/prds/DESIGN-operator-console-uiux.md`, removed; see git history) leaves the new design to a separate proposal. This is that proposal.

Its functions have other homes now:

| Need | Home |
| --- | --- |
| Set the direction | Whiteboard |
| See what counts as done | Feature tree |
| Talk to the PM and the workers, decide, dispatch | Bot chat ([#4775](https://github.com/aimpact-inc/repo-harness/issues/4775)) |
| Operate a terminal | Code mode ([#4776](https://github.com/aimpact-inc/repo-harness/issues/4776)) |
| See work move, across repositories and across time | **No home. This PRD.** |

### Product Direction

- **Thesis:** the page shows motion. Other pages own the state of one item and every action on it.
- **Direction:** all views are pure projections of one event stream at one time `t`. Live is the same projection with `t` equal to now.
- Hard Constraints:
  - Read-only. No action on a project.
  - No second observer, daemon, database or GitHub polling loop.
  - Missing data is shown as missing, for each source. It is never shown as idle, and it does not hide the facts of other sources.
  - A character moves only on evidence of real work. An assignment is not a start, and a failed check is not rework.
  - Use our own pixel cast.
- Recommended Defaults: the page opens on today. Playback stops at now and continues live.
- Freedoms: building details, particles, easing, sample data.
- **What not to do:** do not show percent complete, and do not guess a worker's activity between two events.
- **First proof point (2027-01-01):** passed for the GitHub facts of pull requests, not passed for worker starts. See Measured results.
- **Falsifier:** the owner split the gate on 2027-01-01, because the two views need different facts. Each gate uses all pull requests that merged in the repository on complete days, by any author, from a separate GitHub search. A cut list, an unfinished day or a day without merges is `unmeasurable`, and that is not a pass.
  - **Line:** 90% have an observed commit, a check result and a merge. Passed: 85 of 86 on 2026-12-27, 2026-12-30 and 2026-12-31.
  - **Campus and its characters at work:** 90% also have a recorded worker start. Not passed. Without it, the picture would show workers that nobody observed.

### Feasibility Boundary

- Confirmed at the baseline:
  - One Supervisor per machine is the only SQLite writer and owns the cross-repository BBS cache ([ADR-0008](../adr/ADR-0008-seat-mailbox-supervisor.md)).
  - The mailbox table `assignments` has the repository, thread, role, host and `created_at` of each assignment (`src/effects/board/mailbox-store.ts`).
  - An owner wait has the time of its source record (`BbsWaitV1.created_at` in `src/core/board/bbs/contract.ts`).
  - Dev Activity reads all registered repositories each 60 seconds. It has `merged_at` for 7 days, and the present check and review state of open pull requests. It lists only pull requests of the signed-in user (`src/effects/dev-activity/collector.ts`).
  - The board read has `startedAt` and `completedAt` of each check, but only for the newest commit of a pull request (`src/effects/board/collect-graphql.ts`). The observer keeps a board fresh for 10 minutes after a reader asks for it (`BOARD_LEASE_MS`).
  - The GitHub GraphQL budget was exhausted on the owner's machine while this PRD was written. More polling is not an option.
  - A BBS journal event has a sequence number and no time. The journal keeps the last 2,048 events (`src/core/board/bbs/`). It is not a timeline.
  - The check read has no check run id and no attempt number (`ROLLUP_CONTEXT_NODES` in `src/effects/board/collect-graphql.ts`).
  - The mailbox holds an execution slot while a seat runs a turn (`execution_slots` in `src/effects/board/mailbox-store.ts`). The slot has no time.
- [UNKNOWN]: which local source can name the agent of a task. See Measured results.
- [UNVERIFIED]: 30 frames per second for 12 repositories on the NSH canvas. The browser mockup does not prove it.

### Measured results

Read on 2027-01-01 from this repository. A separate search by merge time, by any author, gives the number of merges. The historical sample used a worker placement/launch as a proxy from this machine’s lifecycle index. It does not prove actual worker startup and must not be backfilled as verified start coverage.

| Day | Merged | With a recorded placement proxy | Share |
| --- | ---: | ---: | ---: |
| 2026-12-26 | 13 | 5 | 38% |
| 2026-12-27 | 19 | 5 | 26% |
| 2026-12-28 | 3 | 0 | 0% |
| 2026-12-29 | 11 | 0 | 0% |
| 2026-12-30 | 26 | 0 | 0% |
| 2026-12-31 | 41 | 0 | 0% |

- **The Campus gate fails even under the old proxy.** There was no worker launch with an issue in the index after 2026-12-27. Actual startup coverage remains unverified until the factual receipts are observed on a complete day.
- **A recorder alone does not repair this.** Of 176 pull requests that merged from 2026-12-27 to 2027-01-01 17:20, only 54 close an issue that has no other pull request. A start that names only an issue cannot be given to the others. Work that `rh` did not start has no record here.
- **The GitHub part is sufficient.** In a sample of 78 merged pull requests from 2026-12-29 to 2026-12-31, all have a commit, a check result and a merge. A commit is not a start, so this does not satisfy the rule.
- GitHub keeps this history with times. One search page of 20 pull requests costs about 4 of the 5,000 points for one hour. A recorder is not necessary for this part.
- In the same sample, 30 pull requests had a failed `Required / CI`. Each failure was on an older commit, so a read of the newest commit does not show it after the merge.
- The mailbox of this machine has 6 wakes in its whole life and no execution slot, and there is no BBS cache file. A slot belongs to a wake, so the first run of a worker has none.
- The claim and the record of a review are often published together, seconds apart. A claim does not prove when a review started.
- One read took 15 to 32 seconds for 13 to 82 pull requests.
- The shared GraphQL budget was exhausted two times on this day, also by other tools. The command then fails and prints no day.

## Users

### Primary Users

- User: an owner who runs several repositories at once.
  - Need: see in a few seconds which repositories work, which are stuck and which wait for an answer.
  - Success signal: the owner opens the correct Bot chat without a tour of each repository.

### Secondary Users

- User: an owner who returns after some hours.
  - Need: see what happened, in order.
  - Success signal: a one-minute replay answers it.

## Success Criteria

| Metric | Target | Measurement Method | Degradation Threshold |
|---|---:|---|---:|
| Periodic GitHub requests added | 0 | Count `gh` and API calls for 10 minutes with the page closed, then open | 0 |
| Line: merged pull requests of complete days with an observed commit, a check result and a merge | 90% | `github_facts` of `rh board day`. The denominator is a separate search. `unmeasurable` is not a pass | 90% |
| Campus: the same, and a recorded worker start | 90% | `complete` of `rh board day` | 90% |
| Events shown with a wrong time or repository | 0 | The same comparison | 0 |
| Time to name the repositories that wait for the owner, with 6 repositories | 5 s | Owner test on the real page | 10 s |

## Acceptance Scenarios

### Scenario 1: several repositories work at the same time

- Given: three repositories each have at least one worker in a task.
- When: the owner opens the Campus.
- Then: three factories are active, each task has one character on a tile in the color of its repository, and the counter says 3.
- Machine-checkable evidence: the scene model has one worker for each open build or review in the stream.

### Scenario 2: replay a failed check

- Given: a pull request failed a required check and passed later.
- When: the owner plays that day.
- Then: the card stays in Test and turns red at the time of the failure. It goes to Build only at the time of new work, and then to Test again.
- Machine-checkable evidence: `dayCards` for a fixed event list, at times before and after each event.

### Scenario 3: a review returns the work

- Given: a review records a blocking finding.
- When: playback passes that time.
- Then: the card stays in Review, turns red and names the review as the reason. It goes to Build when new work starts.
- Machine-checkable evidence: `dayCards` with a `review_returned` event, before and after a `commit_observed` event.

### Scenario 4: an item waits for the owner

- Given: a question is open for the owner.
- When: the owner looks at the Campus or the Line, after a source gives the waits with their times. Slice 2 does not have this source, and its page says so.
- Then: the item stands in Needs you, its repository is first in the list, and a press opens that question in Bot chat.
- Machine-checkable evidence: list order and the target location of the press.

### Scenario 5: follow one item

- Given: a day with several items.
- When: the owner presses one card.
- Then: the other cards dim, the log and the timeline show only this item, and its time does not change when the owner changes the view.
- Machine-checkable evidence: view state after the press and after the switch.

### Scenario 6: more repositories

- Given: 12 registered repositories.
- When: the owner opens the Campus.
- Then: all 12 have a place without overlap, and the owner can zoom, drag and return to the full picture.
- Machine-checkable evidence: the layout function returns no overlapping areas for 1, 3, 4, 5, 8 and 12 repositories.

### Scenario 7 (negative): no data is not idle

- Given: the read of the day failed for one repository.
- When: the owner plays that day.
- Then (must NOT): the factory must not look idle or busy. All its sources are missing, so it goes dark and says that there is no data.
- Machine-checkable evidence: the command exits with an error and prints no day.

### Scenario 8 (negative): no action on the page

- Given: an item waits for the owner.
- When: the owner uses every control on the page.
- Then (must NOT): no request answers, dispatches, approves, merges or sends a message.
- Machine-checkable evidence: a route test. The factory route accepts only GET, and the page calls no write route.

### Scenario 9 (negative): merged is not released

- Given: a pull request merged, and no release contains it.
- When: the rocket starts.
- Then (must NOT): no text says released, published or deployed.
- Machine-checkable evidence: the text of the `merged` event.

### Scenario 10 (negative): one repository does not stop the others

- Given: the reads of one repository fail.
- When: the page updates.
- Then (must NOT): the other repositories must not lose their events or go dark.
- Machine-checkable evidence: a stream with one failed repository.

### Scenario 11 (negative): the same fact is not two events

- Given: two reads report the same merge.
- When: the owner plays the day.
- Then (must NOT): the count of merged items must not increase twice.
- Machine-checkable evidence: both reads give the same event id.

### Scenario 12 (negative): a second run of a check is not rework

- Given: a check failed, and the same commit ran again and passed.
- When: the owner plays that day.
- Then (must NOT): the card must not go to Build, and no character may work on it.
- Machine-checkable evidence: `dayCards` with two results for one commit and no `work_started` or `commit_observed` event.

### Scenario 13 (negative): one merge does not finish the issue

- Given: one issue has two pull requests, and one of them merged.
- When: playback passes the merge.
- Then (must NOT): the other pull request must not show as merged, and the issue must not show as done.
- Machine-checkable evidence: two cards with different stages for one issue.

### Scenario 14 (negative): one missing source does not hide the others

- Given: the check reads of a repository fail, and its mailbox and BBS reads succeed.
- When: the page updates.
- Then (must NOT): the factory must not go dark, and known work and waits must not disappear. Only the check state says unknown.
- Machine-checkable evidence: `missing` names the source `checks` only.

## Non-goals

- Actions on a project: dispatch, answer, approve, merge, message.
- Percent complete.
- A record of each minute of a worker. RH has no such history.
- The handoff graph. The owner dropped it on 2027-01-01.
- The former side view with one lane for each repository. The Campus and the Line cover it.
- A mobile version.
- Lines between tasks of different repositories.
- Remote machines, the persona tester and external chat channels. The [PM PRD](20261231-2110-pm-replaces-orchestrator.prd.md) keeps them for later.
- A history longer than 7 days.

## Module Behaviors

### Module 1 (P0): the day read

- Purpose: give the events of one repository for one local day.
- Command: `rh board day --date <day> --json`. It reads GitHub and the lifecycle index once, stores nothing and does not poll.
- Hard Constraints:
  - No recorder, no table and no second observer. GitHub is the source, and each read is complete in itself.
  - The output names the sources that it did not read (`owner_waits`) or that have no record of the day (`writers`) and each source that GitHub cut (`truncated`).
  - A malformed or failed answer is an error. The command does not print a partial day.
- Time: each event has the time at which its source recorded it. A commit has the time at which GitHub received it (its first check suite). The author time is only the field `commit_time`, because an old commit can arrive today. A commit without a received time gives no event.
- Event kinds:

| Kind | Source |
| --- | --- |
| `opened` | The pull request |
| `work_started` | A local `seat.lifecycle` started receipt from the first authenticated native worker binding and the same bounded foreground verification. An exact PR is matched only when consistent with the known issue. Issue-only starts remain local evidence and do not count towards PR coverage until actual PR linkage is observed. Placement, launch intent, old launch records, commits and missing evidence do not establish a start. |
| `commit_observed` | A commit that GitHub received |
| `check_started`, `check_failed`, `check_passed` | All checks of one exact commit, as one round |
| `review_started` | A review seat launch that names the pull request |
| `review_returned`, `review_passed` | The acceptance record comment, or a GitHub review |
| `merged`, `closed` | The pull request |

- Identity: the key has the pull request, the kind and `source_ref`, the id of the source record: commit, check runs, review, comment or launch. An owner wait will use its own id, so two waits of one issue stay two events.
- Coverage: local receipt coverage only, not global worker completeness. Other machines cannot contribute until a shared, authorized and sanitized factual receipt is available. `measured` with the numbers, or `unmeasurable` with the reason `day_not_finished`, `truncated` or `no_merges`. A missing fact of a cut source makes the day unmeasurable.
- Limits: commits that a force push removed are not in the answer. A failed check that the repository does not require also turns the card red, and the event names it. `truncated` shows when one pull request has more than 15 commits, 40 checks on a commit or 50 comments.
- Live: the page reads today when it opens. It reads again only when the present Dev Activity snapshot shows a change, and not more than once in two minutes.
- Worker start receipts reuse the existing local lifecycle index; no new recorder, second store or polling. One assignment produces at most one confirmed receipt. Unknown app/foreground, stale binding and ambiguous append remain unknown. Only observed worker runtime is known, not its model or unverified claim/bundle members. Shared cross-machine claim/receipt verification remains a separate future scope.
- Later sources, each with its own times: owner waits from the BBS cache, and the agent and the PM input from the PM runtime of [#4760](https://github.com/aimpact-inc/repo-harness/issues/4760). Until then the page says that they are unknown.
- States: Empty (no event today), Loading (a read can take half a minute; show the last day that was read, with its time), Ready, Error.

### Module 2 (P0): Line view and timeline

- Purpose: show where each item of one repository is at time `t`.
- Columns: Build, Test, Review, Merged.
- Request and Needs you have no source with times yet. The page says this in words and draws no empty column. Open questions for now stay at the top of Progress. Each column comes when its source exists.
- Hard Constraints:
  - One pure function in `src/core/` computes the state: `dayCards(events, t)` in `src/core/board/day.ts`. Replay and live use the same function.
  - One card is one pull request. An issue without a pull request has its own card. Cards of one issue show the same issue number.
  - A card shows its number, title, agent and the time in this stage. The color of the repository comes with the Campus, where more than one repository is on the page.
  - Build starts when GitHub received the pull request or a commit. The page does not call this a start of work.
  - A character stands on a card only when a record names the agent: a worker start, or the reviewer of a review record. Otherwise the card has no character, and the page says that the agent is unknown.
  - When a source of waits exists, the state has a stage and a list of open waits. They are separate. A card with an open wait stands in the Needs you column and names the stage in which it stopped. When the wait closes, the card goes to its present stage.
  - The word "assigned" needs the PM runtime.
  - A failed check or a returned review marks the card red in its present column. The card goes to Build only on a later `work_started` or `commit_observed` event.
  - A second run on the same commit stays in Test.
  - Cards of one issue finish separately.
- Live activity: for `t` equal to now only, a character can show the Herdr state of its seat. An unknown state shows a still character.
- Timeline: play, pause, live, drag, speeds 1, 2 and 4, and one mark for each event. One day takes about one minute at speed 1. The event log is the text form of the same data.
- Recommended Defaults: follow the repository that is selected in the app. Show the "Needs you" count of the other repositories beside their names.
- Failure path 1: an item has events that do not form a path. Show its newest known stage. Do not invent the steps between.
- Failure path 2: the title is not available. Show the number. RH does not keep old titles, so the log says that titles are the present ones.

### Module 3 (P1): Campus view

- Purpose: show all repositories and the agents that they share, in one picture.
- Places: one headquarters for the owner, one factory for each repository, one platform for each agent, one test center and one launch pad. The agents come from the agent registry of RH. An agent that the registry does not know stands on an "Other agent" platform.
- Hard Constraints:
  - Layout is a function of the data: four repositories in a block, and one more block when it is full. A platform grows with the work of its agent.
  - Layout has no drawing code, so a test can run it without a window.
  - One character for each task with evidence of work in build or review. An assigned task has no character at work. Its tile has the color of the repository.
  - Bright tracks are the present handoffs. Dim tracks are the handoffs of today.
  - The list shows repositories that wait for the owner first, then those without data, then the busy ones.
  - Scale is a whole number of device pixels, so the pixel art stays sharp.
- Above 12 repositories: put idle repositories into one named group. When more than 12 are active, the picture shows 12 on each page, and repositories that wait for the owner come first. The list names all repositories on every page.
- Failure path: the canvas is too slow. Lower the frame rate of particles first. Never drop an item or a wait.
- Ways out. All of them only open another page:

| Press | Opens |
| --- | --- |
| Factory | Its Line view |
| PM at the factory | The main conversation of this project in Bot mode |
| Item that needs the owner | The exact question in Bot chat |
| Worker or its card | The conversation of this worker, with a link to its terminal in Code mode |

Bot mode ([#4775](https://github.com/aimpact-inc/repo-harness/issues/4775)) and Code mode ([#4776](https://github.com/aimpact-inc/repo-harness/issues/4776)) own the destinations. Until a destination is on main, its link is absent.

## Data Model

`BoardDayV1` in `src/core/board/day.ts` is the contract. RH stores none of it.

## Delivery

| Slice | Result | Ready when | Waits for |
| --- | --- | --- | --- |
| 1. Day read | `rh board day` prints one day of one repository | Done | Nothing |
| 2. Line view | The Line view and timeline on Progress, beside the list | The Line gate passes (done), and scenarios 2, 3, 5, 9, 11, 12 and 13 pass | Slice 1 |
| 3. Campus | All repositories, zoom, drag, full screen | The Campus gate passes, scenarios 1 and 6 pass, and the frame rate is measured on the owner's Mac | Slice 2, and recorded worker starts |
| 4. PM state | PM queue and turn state on the PM character. A lamp says that the PM talks or plans before an issue exists | The page shows a queued and a running input | The PM runtime of #4760 on main |

Progress keeps its list. The factory is a second view of the page, and the list stays the first view until the owner changes this.

Each slice is one pull request that `git revert` can undo. No slice stores data.

### Art

#4815 removed the cast. Restore pictures from `afb8c5fc391fe2ac44a33e6e4b62ace281c7ed13:desktop/assets/office/`: `boss`, `claude`, `claude-headset`, `codex`, `pi`, `cat`, `cat-standing`, `bug`, `sign`. Restore a picture only when a view uses it: the Line uses `claude`, `codex`, `pi`, `cat` and `bug`. Take only the picture-packing logic from the old `desktop/scripts/build-office-art.py`. Do not restore the old scene, state or routes. Do not restore `room.png` or `building.png`: they have fixed rooms and desks. Code draws the new buildings. Do this in slice 2, where the first consumer is.

### Proposed feature tree change

Only the PM writes `docs/feature-tree.yaml`. The id stays, because an id never changes.

```yaml
- id: pixel-office
  name: "软件工厂：看几个项目的工作怎么流动，也能回放"
  story: "负责人同时开几个项目，想一眼看出哪里在动、哪里卡住、哪里等他，回来时也想知道这几个小时发生了什么。"
  scenarios:
    - name: "几个项目同时开工"
      given: "三个项目都有 agent 在干活"
      when: "负责人打开全厂"
      then: "三座工厂都在动，每件真正开工的工作有一个角色，颜色说明它属于哪个项目"
    - name: "回放今天"
      given: "今天有一个 PR 测试失败，后来合并了"
      when: "负责人播放今天"
      then: "这件工作停在测试并变红，有人重新动手后才回到制造，再通过测试，最后合并，时间和记录一致"
    - name: "没有数据就说没有"
      given: "有一段时间没有读到某个项目"
      when: "播放到这段时间"
      then: "这座工厂变暗并写明没有数据，不显示成空闲；只缺一种数据时，只标出那一种"
  excludes:
    - "派工、回答、批准和合并，这些在 Bot 对话里做"
    - "完成百分比"
    - "手机版"
```

## Performance Targets

| Target | Number | Measurement Method | Degradation Threshold |
|---|---:|---|---:|
| Read one day of events for 12 repositories | 100 ms | Timer in the route test with 2,000 events | 300 ms |
| Campus frame rate, 12 repositories and 30 items | 30 fps | NSH frame timer on the owner's Mac | 20 fps |
| Work when the page is hidden | 0 frames | The same timer | 0 |

## Adjacent Patterns

The owner gave five screenshots on 2027-01-01. The notes come from the images only. Nobody tested the products.

| Pattern | What we take | Where it does not fit |
| --- | --- | --- |
| Board with characters on the cards | The worker stands on its card and moves with it | Its "Ship it?" button. Decisions stay in Bot chat |
| Factory map with lead bots and repositories | One picture of all repositories, with a way into each one | Its static cards do not show parallel work |
| Board of one factory | A separate "Needs you" column | "Approve all", progress bars and live computer pictures. Code mode has the real terminals |
| Map of roles and handoffs | Handoffs as visible lines | Its fixed roles and repository catalog |
| Message graph with playback | Time as a control | A separate graph view, which the owner dropped |

We build the picture ourselves. The cast is ours, and the layout depends on RH data.

## Known Unknowns

| Item | Impact | Resolution Path | Owner |
|---|---|---|---|
| Work start and agent name | The Campus gate cannot pass | Each worker run records the time, the repository, the issue, the agent, and the pull request when it exists. A start that names only an issue needs a later link to one pull request. Do not guess from a commit or a branch name | The owner of #4760 |
| [UNKNOWN] Source of closed owner waits | Replay cannot show when the owner answered | Show open waits for now only, until a source has the time | Implementer of slice 2 |
| Time of one read | 15 to 32 seconds is slow for a page | Keep the finished days in memory, and show the last read while a new one runs | Implementer of slice 2 |
| [UNVERIFIED] Cached layers and frame rate of the NSH canvas | The Campus can be slow | A short test at the start of slice 3 | Implementer of slice 3 |
| The PM work on #4760 changes the Supervisor, the mailbox and Dev Activity | Conflicts in the same files | Slices 1 and 2 do not change those files | PM |

## Developer Handoff

You are implementing this PRD.

- Build first: slice 2, on the output of `rh board day`. Do not start slice 3 before its gate passes.
- Do not reinterpret: playback only; no new GitHub polling; no stored copy; missing data is not idle; assigned is not started; a failed check is not rework; merged is not released; one pure state function.
- You may improve: event compaction, drawing, motion, and the speed of the replay.
- Verify with: `bun run check:type`, `bun run check:state-boundaries`, `bun run check:cli-manifest`, the affected test files with `bun run test:files`, and a comparison of one real day with GitHub.
