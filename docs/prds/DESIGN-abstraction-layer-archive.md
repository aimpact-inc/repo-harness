# Earlier ideas and when to revisit them

> **Draft for review.** This index records the history of the [proposal](20261230-1730-abstraction-layer.prd.md). It grants no authority to start work.

[Read all six original files](https://github.com/aimpact-inc/repo-harness/tree/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds) · [Original decision record](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L62-L88) · [Original board](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-board.md)

To reconsider an idea, open its original proposal first. Identify the assumption that changed. Compare the old evidence with what is available now. Record the new decision and link back to the old one, even if the outcome is still “defer”. Reuse an ID only for the same idea.

## Dropped before the first draft

The original archive records no implementation for these three ideas. Keep the distinctions between owner choices and the authors' assumptions.

| Original idea | Why it was set aside and what remains useful | Look again when |
| --- | --- | --- |
| [P7 · Show the graph on demand](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-archive.md?plain=1#L7) | The owner wanted a resident layer. On-demand display could still reduce visual load. | People use the index but regularly ignore the graph. |
| [P9 · Copy an existing canvas](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-archive.md?plain=1#L8) | The owner declined a copy. Other tools can still inform interaction choices. | A specific task cannot be completed with text and Mermaid. |
| [P10 · Build a canvas, service or protocol](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-archive.md?plain=1#L9) | The authors expected existing components to suffice. The missing capability has yet to be shown. | The trial succeeds and a reproducible gap remains in the existing components. |

## Set aside in revision 2

These are proposals from revision 1. The review changed their priority or method. It did not establish that they will never work.

| Original proposal | Limitation and useful part | Look again when |
| --- | --- | --- |
| [Standing only in the graph](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-rules.md?plain=1#L70-L75) | IDs and edge counts survive a P6/P8 style swap. Keep the visual distinction while text carries the choice. | A renderer can prove the exact correspondence of each entry and provide an accessible text view. |
| [Public acknowledgements for every read](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-rules.md?plain=1#L22-L32) | Frequent comments add work. A record of which assumptions a worker used still helps. | A stale delivery cannot be diagnosed from the existing handoff and receipts. |
| [Four fixed comments and a time cursor](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-rh-adapter.md?plain=1#L7-L20) | Position can change and edits reappear in time queries. A compact entry point remains useful. | A new storage option can preserve identity across edits, deletion and handoff. |
| [Daily questions and public trial logs](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-rh-adapter.md?plain=1#L60-L64) | Repeated prompts and public measurements cost attention and privacy. Accuracy checks still matter. | Missed errors justify a time-limited, private sampling plan. |
| [A closed PR for every parked change](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-rh-adapter.md?plain=1#L38-L40) | A disposable PR adds CI and publication overhead. Recovering the exact work remains essential. | Approved private retention cannot preserve work through branch deletion. |
| [W1 and W2 as the only live subjects](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L189-L207) | They exercise communication and display, while the example expands M1. Keep self-use for the first test. | The product has independent evidence and the two capabilities need an integration trial. |
| [Retire overlapping workflows](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/20261230-1730-abstraction-layer.prd.md?plain=1#L183) | The board cannot prove that evidence history, PRD checks, retrospectives or stop procedures are redundant. | Each consumer has a verified replacement or a separate retirement decision. |

## Set aside in revision 4

| Original proposal | Limitation and useful part | Look again when |
| --- | --- | --- |
| [Ask the owner before a board change](https://github.com/aimpact-inc/repo-harness/blob/2e1f00078f393bfdcee39c00356bc1a77127a6ec/docs/prds/DESIGN-abstraction-layer-rules.md?plain=1#L46) | The owner rejected the gate because it stops the automation and costs attention. Naming who decided and keeping the old entry remain useful. | The owner often reverses PM changes, or a wrong change causes work that is costly to undo. |

## Outside the trial

See the [disposition of W1 through W4](DESIGN-abstraction-layer-work-items.md). Neither removal below is authorized. The original proposals contain the file scope and estimates.

- **[W5 · Strategy reflection](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md?plain=1#L46-L51).** No project use was identified in the original inventory. File fingerprints can still detect stale evidence. Reassess independently after checking installed and downstream usage, or if stale assumptions repeatedly escape review.
- **[W6 · Three architecture commands](https://github.com/aimpact-inc/repo-harness/blob/6da904cf055c6818d6b4366f9cbb455b28afe8e9/docs/prds/DESIGN-abstraction-layer-work-items.md?plain=1#L53-L58).** A short architecture index and automated rules remain useful ideas. Missing local policy files cannot rule out custom policies or presets. Reassess only with separate evidence about callers and the effect of removal. Preserve the distinction between `rh arch slice` and `rh arch projection slice`.

## Recover the original text

The initial commit is `6da904cf055c6818d6b4366f9cbb455b28afe8e9`. The branch `archive/abstraction-layer-prd` keeps the original commit and its revisions together. After fetching it, use these read-only commands to see the proposal and its changes. Use an exact revision from the log when comparing two drafts.

```sh
git show 6da904cf055c6818d6b4366f9cbb455b28afe8e9:docs/prds/20261230-1730-abstraction-layer.prd.md
git log --oneline 6da904cf055c6818d6b4366f9cbb455b28afe8e9^..origin/archive/abstraction-layer-prd -- 'docs/prds/*abstraction-layer*'
git diff 6da904cf055c6818d6b4366f9cbb455b28afe8e9 origin/archive/abstraction-layer-prd -- 'docs/prds/*abstraction-layer*'
```
