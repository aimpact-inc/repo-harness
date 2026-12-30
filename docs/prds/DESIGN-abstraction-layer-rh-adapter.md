# Abstraction layer: rh adapter

> **Draft for review, not in force.** Companion of the [abstraction layer PRD](20261230-1730-abstraction-layer.prd.md). An agent must not follow this file as a rule.
>
> Proposed and Unverified. The commands ran only against a stand-in for `gh` and `rh`.

The board is the body of issue `N`, with the labels `status:deferred` (so that rh does not dispatch it) and `whiteboard`. Four comments follow in a fixed order: rules, this adapter, the decision record of the first board (from the PRD), and the archive. Later records stand under their version comments. The conversation is locked. The rh orchestrator is the PM.

```bash
R=repos/aimpact-inc/repo-harness/issues; C=$R/N/comments
gh issue view N --json body -q .body                                      # read the board
gh api "$C?per_page=3" --jq '.[].body'                                    # rules, adapter, record
gh api "$C?per_page=4" --jq '.[3].body'                                   # archive
gh issue view N --json body -q .body | grep -E '^## .* v[0-9]+'           # versions
gh api --paginate "$C" --jq '.[].body | select(test("P3([^0-9]|$)"))'     # history of one pin
gh api --paginate "$C?since=<last read>" --jq '.[] | .created_at, .body'  # PM: new comments
gh issue comment N --body-file <file>                                     # every action
```

The PM ends each comment with `read up to <time>`. A new session finds its position there.

## Messages

Comments are the record. The mailbox carries messages between the PM and one worker. A message holds only the issue number, the version and the affected pins. The mailbox wakes an idle seat by its own route. Herdr shows a worker's chat and lets the person type.

```bash
seat_mail() { rh mail send --repository-id "$REPO_HARNESS_SEAT_REPOSITORY" "$@"; }
seat_mail --role orchestrator --purpose report --body 'Proposal: board #N, P3'                        # worker to PM
seat_mail --role orchestrator --purpose report --body 'The person changed issue #<n>: "<words>"'      # worker to PM
seat_mail --thread-id issue:<n> --role worker --purpose coordinate --body 'New version: board #N, M1 v5, affects P3, P6'
```

- `rh mail ack <message-id>` shows receipt only. It does not replace the acknowledgement comment.
- A busy seat gets mail after its turn until [W1](DESIGN-abstraction-layer-work-items.md) lands. So compare versions before you hand in.
- The person types in the worker's Herdr pane and presses `Enter`. The PM does not use `hc send` (a typed message into a pane): it keeps no message and gives no receipt. Text inside `<hc …>` comes from an agent, not from the person.
- Without `REPO_HARNESS_SEAT_REPOSITORY` the session has no mailbox. Everything else stays the same, and the person carries urgent notices.

## Parked work

Close an open PR without a merge. If there is none, open a draft PR and close it. Name the pin in the title, and write no `Closes`. Then `git fetch origin pull/<PR>/head` finds the work after the branch is gone. The record holds the PR number and the commit.

## PM writes

```bash
gh issue view N --json body -q .body > /tmp/board.md    # edit it, then compare graph and entries
diff <(sed -n '/^```mermaid/,/^```/p' /tmp/board.md | grep -oE '[MP][0-9]+' | sort -u) \
     <(grep -oE '^- \*\*[MP][0-9]+' /tmp/board.md | grep -oE '[MP][0-9]+' | sort -u)
gh issue comment N --body-file <version comment>        # prints the link for the pin
gh issue edit N --body-file /tmp/board.md
gh issue view N --json body -q .body | diff -B - /tmp/board.md    # no output: now notify
```

To drop a pin, first add its line to the archive comment with `gh api -X PATCH "$R/comments/<id>" -F body=@<file>` and read it back.

## Links into rh

- A part with code links to its page under `docs/architecture/modules/`. A pin may link to a node under `.archcontext/model/nodes/` at a fixed commit.
- ADR promotion uses the normal way: an issue, a worker's PR and a review by another model family. A dropped option goes under `Retired Options` of the new ADR.

## During the trial only

- End of the day: `Day | minutes | graph opened or not | P<n> right or wrong`.
- `Drift | what | found by person or agent | commit | lines voided`. Not for work that only a new version made stale.
- `No place | what, and which levels were opened`: when no action or level fits, or when workers needed three rounds with each other.
