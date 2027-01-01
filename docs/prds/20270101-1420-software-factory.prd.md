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
- P0 surface: one event stream, and the Line view of one repository with a timeline.
- P1 surface: the Campus view of all repositories.
- Core metric: the view adds zero periodic GitHub requests.
- Hard constraint: playback only. The page starts, answers and merges nothing.
- Key risk: RH stores the present state, not the history.
- Unknowns: how much of the work the present Supervisor reads cover; NSH canvas speed.
- Acceptance scenarios: 14, of which 8 are negative.
- Suggested next step: slice 1, the event stream for one repository.

## Problem

The former Pixel Office drew the retired process: one room for each parent issue, with an orchestrator, a gatekeeper, a batch and a door. [#4815](https://github.com/aimpact-inc/repo-harness/pull/4815) removed it, and decision D15 of the [operator console brief](DESIGN-operator-console-uiux.md) leaves the new design to a separate proposal. This is that proposal.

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
- **First proof point:** record one full day of one repository, and compare each merge, failed check and owner wait with its source record. The day starts after the recorder starts. RH cannot restore an earlier day.
- **Falsifier:** take all pull requests that merged in the repository on that day, by any author, from one separate GitHub read. If fewer than 90% of them have a work start, a check result and a merge in the stream, stop before the Line and the Campus. The picture would then be mostly invented.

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
- [UNKNOWN]: which pull requests the Supervisor reads when no parent issue exists.
- [UNVERIFIED]: 30 frames per second for 12 repositories on the NSH canvas. The browser mockup does not prove it.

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
| Merged pull requests of one recorded day with a work start, check result and merge | 90% | One separate, bounded GitHub read of all merges of the day gives the denominator. Report complete, missing and unsupported items | 90% |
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
- Machine-checkable evidence: `factoryAt` for a fixed event list, at times before and after each event.

### Scenario 3: a review returns the work

- Given: a review records a blocking finding.
- When: playback passes that time.
- Then: the card stays in Review, turns red and names the review as the reason. It goes to Build when new work starts.
- Machine-checkable evidence: `factoryAt` with a `review_returned` event, before and after a `work_started` event.

### Scenario 4: an item waits for the owner

- Given: a question is open for the owner.
- When: the owner looks at the Campus or the Line.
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

- Given: the Supervisor was off from 12:10 to 13:10.
- When: playback passes this interval.
- Then (must NOT): the factory must not look idle or busy. All its sources are missing, so it goes dark and says that there is no data.
- Machine-checkable evidence: `factoryAt` returns `unknown` for each source in the gap.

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

- Given: two reads report the same merge, and the Supervisor restarts between them.
- When: the owner plays the day.
- Then (must NOT): the count of merged items must not increase twice.
- Machine-checkable evidence: record the same source fact twice and read one event.

### Scenario 12 (negative): a second run of a check is not rework

- Given: a check failed, and the same commit ran again and passed.
- When: the owner plays that day.
- Then (must NOT): the card must not go to Build, and no character may work on it.
- Machine-checkable evidence: `factoryAt` with two results for one commit and no `work_started` event.

### Scenario 13 (negative): one merge does not finish the issue

- Given: one issue has two pull requests, and one of them merged.
- When: playback passes the merge.
- Then (must NOT): the other pull request must not show as merged, and the issue must not show as done.
- Machine-checkable evidence: two cards with different stages for one issue.

### Scenario 14 (negative): one missing source does not hide the others

- Given: the check reads of a repository fail, and its mailbox and BBS reads succeed.
- When: the page updates.
- Then (must NOT): the factory must not go dark, and known work and waits must not disappear. Only the check state says unknown.
- Machine-checkable evidence: a gap for the source `checks` only.

## Non-goals

- Actions on a project: dispatch, answer, approve, merge, message.
- Percent complete.
- A record of each minute of a worker. RH has no such history.
- The handoff graph. The owner dropped it on 2027-01-01.
- The former side view with one lane for each repository. The Campus and the Line cover it.
- A mobile version.
- Lines between tasks of different repositories.
- Remote machines, the persona tester and external chat channels. The [PM PRD](20261231-2110-pm-replaces-orchestrator.prd.md) keeps them for later.
- A history longer than 7 days, and a backfill from GitHub.

## Module Behaviors

### Module 1 (P0): event stream

- Purpose: keep the times of the facts that RH already reads.
- Hard Constraints:
  - Reuse first. The BBS journal supplies changes in waits and merges, the mailbox supplies assignments and execution slots, and the shared GitHub reads supply pull requests, checks and reviews.
  - Slice 1 first lists which events these sources can supply and which are missing. Only then does it add storage.
  - Storage, if it is necessary, is one bounded derived table in the existing SQLite store of the Supervisor.
  - The stream is a derived view. It closes no task, proves no receipt and authorizes nothing. RH can delete it without loss of a project fact.
  - Each event has a repository from the first version, so the Campus needs no format change.
  - The store has no title, message text, prompt or path. The page joins the title from the present reads.
- Time rules:
  - `source`: the time in the source record. Use it when it exists.
  - `observed`: the time at which RH first saw the change. The page marks it with "about".
- Event kinds:

| Kind | Source | Time |
| --- | --- | --- |
| `request_opened` | The issue, or the PM input record when the PM runtime of [#4760](https://github.com/aimpact-inc/repo-harness/issues/4760) has one | source |
| `assigned` | Worker assignment, or the claim comment | source |
| `work_started` | The worker's thread takes an execution slot, or a new commit appears on the pull request | observed for a slot, source for a commit |
| `check_started`, `check_failed`, `check_passed` | Required check of one exact commit | source when the read has it, else observed |
| `review_assigned` | Reviewer assignment | source |
| `review_started` | The reviewer's thread takes an execution slot | observed |
| `review_returned`, `review_passed` | Review record | source |
| `wait_opened` | Owner wait | source |
| `wait_closed` | The wait with this exact id is absent from a complete read of the same scope (`waits_complete`) | observed |
| `merged` | `merged_at` | source |
| `closed` | Pull request closed without a merge | source |

- Identity:
  - The key of an event is the repository, the pull request or issue, the exact commit, the check and its run id, the thread or assignment, and the kind. Parts that do not apply are empty.
  - To tell two runs of one check apart, add the run id to the existing GitHub query. Do not add a request. Measure the query cost before and after.
  - When the source has no run id, the page shows the last result as an observation. It does not count attempts.
- Normal path: a read settles, the recorder compares it with the last facts, and it writes the new events in one transaction.
- Failure path 1: a read fails or is incomplete. The recorder writes no event from it and opens a gap for that repository and that source. The other sources continue.
- Failure path 2: the Supervisor was off. At the start it records a gap for each source from its last successful read to now. A fact with a source time in this interval can still appear, but the gap stays.
- States: Empty (no event today), Loading (no read yet), Ready, Error (the Supervisor is not available; say how to start it).
- Dependencies: the Supervisor. PM input records wait for the PM runtime on main. Do not depend on the draft [#4770](https://github.com/aimpact-inc/repo-harness/pull/4770).
- Retention: 7 days, the same as the Dev Activity window.

### Module 2 (P0): Line view and timeline

- Purpose: show where each item of one repository is at time `t`.
- Columns: Request, Build, Test, Review, Needs you, Merged.
- Hard Constraints:
  - One pure function in `src/core/` computes the state: `factoryAt(events, gaps, t)`. Replay and live use the same function.
  - One card is one pull request. An issue without a pull request has its own card. Cards of one issue show the same issue number.
  - A card shows its repository color, number, title, agent and the time in this stage.
  - The state has a stage and a list of open waits. They are separate. A card with an open wait stands in the Needs you column and names the stage in which it stopped. When the wait closes, the card goes to its present stage.
  - An assigned card stays in Request and says "assigned" until work starts.
  - A failed check or a returned review marks the card red in its present column. The card goes to Build only on a later `work_started`.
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

```jsonc
{
  "version": "1",
  "entities": [
    {
      "id": "factory_event",
      "owner": "supervisor", // derived; not an authority
      "fields": {
        "event_id": "string", // digest of the identity in Module 1
        "repository_id": "string", // GitHub numeric id, as in the mailbox and BBS
        "issue": "number | null",
        "pull_request": "number | null",
        "head_sha": "string | null",
        "check_run": "string | null", // null when the source has no run id
        "thread": "string | null", // thread or assignment
        "kind": "string", // closed list of Module 1
        "at": "datetime",
        "time": "source | observed",
        "agent": "string | null", // id from the agent registry; null when unknown
        "source_ref": "string" // check run, comment, assignment or question id
      }
    },
    {
      "id": "factory_gap",
      "owner": "supervisor",
      "fields": {
        "repository_id": "string",
        "source": "bbs | mailbox | pull_requests | checks | reviews",
        "from": "datetime",
        "to": "datetime | null" // null while the gap is open
      }
    }
  ],
  "relationships": [
    "One card is one pull request, or one issue without a pull request. An issue can have several cards."
  ]
}
```

## Delivery

| Slice | Result | Ready when | Waits for |
| --- | --- | --- | --- |
| 1. Event stream | A list of the events that present sources can supply, then a read-only command that prints one recorded day of one repository | The first proof point passes, and the coverage is 90% or more. No drawing work starts before this | Stable source hooks in the PM runtime work of #4760 |
| 2. Line view | The Line view and timeline on Progress, beside the list | Scenarios 2–5 and 7–14 pass in the real app | Slice 1 |
| 3. Campus | All repositories, zoom, drag, full screen | Scenarios 1 and 6 pass; frame rate measured on the owner's Mac | Slice 2 |
| 4. PM state | PM queue and turn state on the PM character. A lamp says that the PM talks or plans before an issue exists | The page shows a queued and a running input | The PM runtime of #4760 on main |

Progress keeps its list. The factory is a second view of the page, and the list stays the first view until the owner changes this.

Each slice is one pull request that `git revert` can undo. If slice 1 adds a table, drop the table to undo it; no project fact is lost.

### Art

#4815 removed the cast. Restore only these nine pictures from `afb8c5fc391fe2ac44a33e6e4b62ace281c7ed13:desktop/assets/office/`: `boss`, `claude`, `claude-headset`, `codex`, `pi`, `cat`, `cat-standing`, `bug`, `sign`. Take only the picture-packing logic from the old `desktop/scripts/build-office-art.py`. Do not restore the old scene, state or routes. Do not restore `room.png` or `building.png`: they have fixed rooms and desks. Code draws the new buildings. Do this in slice 2, where the first consumer is.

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
| [UNKNOWN] Coverage of Supervisor reads without a parent issue | The stream can miss ad hoc pull requests | Slice 1 measures it. If coverage is low, send the Dev Activity facts to the Supervisor through its existing service. Do not add a GitHub loop | Implementer of slice 1 |
| [UNKNOWN] Cost of the check run id in the GitHub query | A higher cost uses the shared budget | Measure one query before and after the change | Implementer of slice 1 |
| [UNKNOWN] Results of checks on older commits | A failure can be lost when two commits come between two reads | Count the cases in the proof day. Accept and mark them | Implementer of slice 1 |
| [UNVERIFIED] Cached layers and frame rate of the NSH canvas | The Campus can be slow | A short test at the start of slice 3 | Implementer of slice 3 |
| The PM work on #4760 changes the Supervisor store and observers | Conflicts in the same files | Read the state of #4760 before slice 1, and agree the order with its owner | PM |

## Developer Handoff

You are implementing this PRD.

- Build first: slice 1, for one repository, with the command that prints one day.
- Do not reinterpret: playback only; no new GitHub polling; a gap is not idle; assigned is not started; a failed check is not rework; merged is not released; one pure state function.
- You may improve: event compaction, drawing, motion, and the speed of the replay.
- Verify with: `bun run check:type`, `bun run check:state-boundaries`, `bun run check:cli-manifest`, the affected test files with `bun run test:files`, and a comparison of one real day with GitHub.
