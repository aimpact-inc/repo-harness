# Multi-persona Tester: product and user journey evidence

Status: design proposal, not implementation. This is the last module of the PM refactor, after the stable project Bot, mailbox, composed context, shared resource observations and acceptance boundaries are proven. See [PM refactor #4732 at 545f61a](https://github.com/aimpact-inc/repo-harness/blob/545f61a5176a96561d03d020d32e5bfed97e571d/docs/prds/20261231-2110-pm-replaces-orchestrator.prd.md). No paid run or external account is required to approve this design.

## Outcome

Help the owner find product and UX problems before they become expensive changes. Independently simulate how different users pursue a stated need, check the real application when available, and turn evidence into useful product decisions. Use spare authorized compute and model allowance where suitable. The PM remains the project maintainer and decision coordinator. A Tester is a role for a bounded evaluation attempt, not another persistent Bot or seat.

A successful test leaves the owner with a concise answer: can a person reach the intended result, where did progress stop, what is known or unknown, and which improvement is worth doing next? The primary product outcome is removing avoidable observed obstacles between the user and the intended result: needless decisions, repeated inputs, waiting, transitions, and comprehension friction. Preserve necessary consent, security and meaningful feature requirements; distinguish their purpose from avoidable burden. The objective is a simpler validated journey without detours, not simulated business conversion. More tests or more model turns are not the objective. The most valuable finding is often where a user gives up despite technically possible completion. A model's tendency to solve a problem is a bias to control, not a success metric.

## Existing contract and gap

Read at RH main `55c55a2eaead7123aa42f077579f3a2eb3b0248e`:

- [Feature-tree format](../../assets/reference-configs/feature-tree.md) defines stable need and feature IDs, cross-feature journeys and one-action observable Given/When/Then scenarios. [Parser](../../src/core/ci/feature-tree.ts) rejects unknown fields, duplicate IDs and ambiguous scenario names; state is not a field. A persona or run result cannot be added arbitrarily to this schema.
- [Feature-tree skill](../../assets/skills/repo-harness-feature-tree/SKILL.md) links scenarios to issue/PR evidence, leaves the tree to the PM, and requires independent checks in the real application. The coding agent does not accept its own work.
- [Journey guide](../../assets/skills/repo-harness-feature-tree/references/journey.md) already separates User, Application and Judge in fresh sessions. The User does not receive the tree, expected steps or code. Paper runs check the design, not the software. Results belong in an issue or linked file by step number and feature ID, not in the tree. A run on the owner's computer needs approval.
- [Parser tests](../../tests/feature-tree.test.ts) cover a joined journey, bad IDs, unknown features, missing results and refused state. [Desktop fixture](../../desktop/app/features/feature-tree/feature-tree.fixture.ts) contains a two-step journey (find a wrong entry, then tell the PM) and the `pm-chat` scenario “A press quotes”. These are testable references, not actual multi-persona UX evidence.

The missing product capability is repeatable persona selection, isolation, evidence correlation and synthesis across multiple attempts. Keep the existing feature tree, scenario and issue semantics. Do not create a second product model.

## Roles and inputs

| Role | Receives | Produces |
| --- | --- | --- |
| PM | Whiteboard intent, linked need, journey, feature scenarios, actual resource and scope facts | Evaluation brief, sampling plan and approved fixture; recommendation, decision or issue |
| User (Tester agent) | Synthetic persona, intended goal, starting state and the observable application surface | Actions, observations, completion or stop reason; never a proposed implementation |
| Application | On paper, only the current design scenarios; in GUI mode, the fixed isolated app and test data | Responses/screens and observable behavior; no private user goal |
| Judge | Versioned scenario, declared persona assumptions and run record; not the coding agent's explanation | Evidence classification, missing data, pattern comparison and recommendations |

Each User and Judge has a separate fresh context. Give each User an independent disposable workspace and session, isolated browser profile or approved device/fixture account, and reset fixture state. Its tools expose only the normal user-facing test surface: screen or accessibility tree, click, type and ordinary help where supported. The User receives no source repository, whiteboard, feature tree, expected route or result, hidden acceptance oracle, implementation clues, PM/worker/Judge context, prior attempt, other persona's results or Judge feedback. Scope the actual environment and tool permissions to the approved test surface; do not depend on a prompt alone to isolate reads. If a necessary visual tool, fixture or authorization is unavailable, report incomplete rather than use a hidden API or other non-user path. On paper, an independent Application role says “not defined” when the scenarios do not specify a response. In a real run the application supplies the response. No actor gives a hint, modifies a scenario mid-run or continues past a genuine stop to improve the score.

### Persona profile

A profile describes a hypothesis about one user and their environment, not a model, vendor identity or real person. It is a declarative part of the evaluation brief, with a local profile ID and revision:

| Dimension | Examples and use |
| --- | --- |
| Goal and motivation | Correct an inaccurate project goal; first-time evaluation vs repeat use |
| Task familiarity | New to RH; familiar with project tracking; returning after a break |
| Skills and knowledge | Relevant domain vocabulary and technical confidence; not instructions for the expected path |
| Constraints | Language, time budget, device/display/input mode, bandwidth and available accessibility settings |
| Starting context | Known facts, permitted test role, pre-existing fixture state; no private data or production credentials |
| Disengagement disposition | Patience, time/effort budget, confidence, trust, available alternatives and opportunity cost, retry tolerance and willingness to seek ordinary help |

Choose only dimensions relevant to the need. Do not invent demographic claims, represent a model as a real participant or derive population proportions from persona labels. A profile can be reused as a named brief or reference if useful; do not add a canonical persona database or copy feature scenarios into profiles. Persistent product assumptions and approved behavior belong at the existing owning source.

## Abandonment is a first-class behavior

Do not instruct the Tester to finish at all costs. People can leave after a small hesitation, confusing label or additional step, even when a developer or a problem-solving model could find a solution. Set profile-specific patience and disengagement conditions before the run, with consistent parameterized or sampled differences recorded by profile revision and reproducible seed where supported. Treat these as hypotheses, not measured human thresholds. At each observable step, the User decides whether to continue, retry, seek ordinary in-product help or abandon based only on the intended goal, the visible surface, its profile and remaining time/effort budget. No hidden API, source inspection, developer detour, unlimited retries or Judge hints; a result reached through such a shortcut is not a successful user journey. The User is free to stop even if an acceptance scenario can technically pass.

Record the exact exit step, observable interface and observed friction, User's stated reason and disposition. Judge separately whether the evidence establishes a product failure/friction, a persona choice despite working behavior, or a technical fixture/runtime interruption; do not force uncertain attribution. Count abandonment as a valid, completed evaluation observation, not a failed Tester execution. A failure assertion about the product remains distinct from a user deciding the effort is not worth it. Compare repeated cohorts using the same brief and comparable fixtures; after a correction, keep the actual fix and earlier results hidden from fresh Users. Synthetic abandonment frequencies are not observed customer churn or conversion estimates.

## Evaluation loop

1. **Select.** Read the relevant whiteboard intent, stable feature IDs, journey and scenarios. Pick a real development question, risk or unresolved acceptance condition. If scenarios are missing, propose them through the PM first. Select representative contrasting synthetic profiles and boundary cases; record the sampling reason, repetition budget and stop conditions before any result. Avoid running every combination by default.
2. **Prepare.** Pin the app build/commit, feature tree revision, scenario names and fixture version. Choose paper, deterministic acceptance or isolated GUI simulation. Define the observable task end and evidence to keep; verify authorization, isolated disposable test data, permitted environment and actual capability. Missing sources or unsupported observations stay unknown.
3. **Run.** Start fresh isolated attempts. For concurrent profiles, use independent state, identities and fixture copies; reset between attempts. The Tester sees its goal and starting interface only. Stop at task success, inability to proceed, declared budget or scope boundary. Do not add hints. A technical interruption stays distinct from a user-like stop or abandonment.
4. **Judge.** Compare the exact record to the scenario. Keep deterministic scenario outcomes separate from simulated behavioral findings. Compare repeated attempts and contradictions, and cite source evidence. Use an independently selected capable Judge for synthesis; no automatic pass merely because a model says it succeeded.
5. **Decide.** The PM reports material facts and confidence limits, diagnoses likely causes as hypotheses, and recommends a concrete change, alternatives and tradeoffs. Link an issue to the stable feature ID. Preserve the original criteria; only the PM changes canonical product decisions through the existing authorized path. Do not alter an acceptance scenario to make a failing run pass.
6. **Retest.** After correction, rerun the same task/fixture and comparable persona set with fresh sessions, recording both versions. Report improvements, regressions and cases not comparable. Add deterministic regressions for corrected observable behavior.

Example: given the existing `pm-chat` quote scenario, evaluate finding a wrong entry and telling the PM with a new user and a returning user. The deterministic check is that pressing the box quotes its title without sending a message. A simulated user may not find the box or may mistake the quote for a sent message; record that behavior separately and propose an affordance change. Use the local synthetic fixture; no real project message is sent. This is an illustrative design, not a test result.

## Evidence and measurement

| Lane | What it can establish | What it cannot establish |
| --- | --- | --- |
| Paper simulation | Ambiguity, missing states or plausible UX failure hypotheses | Implemented behavior or customer response |
| Deterministic acceptance | Observable scenario result at a fixed build and fixture; independently measured pass/fail | Representative discoverability or usability in the population |
| Agent-mediated GUI journey | What a simulated persona did and what the actual interface returned during this isolated attempt | Real human behavior, adoption or market demand |
| Real user or market research | Actual observed participants/results under a separately approved research design | More than the collected evidence and sample support |

The test brief and each attempt have stable project, need, feature/step/scenario, run and attempt references. Record profile revision, observed model/harness, app build and exact tree/scenario revision, fixture/environment, mode, timestamp, scope, completion status and evidence source. Correlate Judge results to those references; stale or mismatched responses do not replace current evidence. For each step retain the existing result vocabulary: passed, failed, not reached or not defined; distinguish cancelled, unavailable, interrupted and unknown attempt outcomes. A result has a source and freshness, not just a score.

Measure only observable quantities:

- Task completion and scenario result, with the attempted/eligible denominator and counts of unavailable, interrupted and unmeasured attempts shown separately.
- Time and interaction counts where instrumentation actually records them; keep model or system latency separate where possible. No inferred “human time”.
- Friction: wrong turns, retries, confusion or blocked actions supported by the trace; stop/abandonment reason within this attempt, not real-world churn.
- Accessibility: observable keyboard navigation, focus or other supported settings and checks; synthetic profiles do not certify WCAG conformance or substitute for people with disabilities.
- Variation across comparable profiles and repeated attempts, sample size and uncertain/contradictory findings. Do not claim statistical representativeness or predict conversion rates from these observations.

### Synthetic user funnel and variant comparison

The Tester should provide a traditional product funnel over the existing feature journey, built from observed transitions rather than a new funnel ledger. For each step and persona cohort, show eligible, entered, continued, ordinary-help, retry, abandoned and completed counts; distinguish terminal outcomes from repeatable events such as retries. State the step-entry denominator and cohort denominator, time/friction evidence and exit reasons where measured. Keep not reached, unavailable, cancelled, interrupted and unknown/incomplete observations visible separately; do not collapse them into abandonment or silently remove them from the denominator. The funnel is a rebuildable view of versioned trial evidence, not a real customer conversion rate or market attrition estimate.

Compare design or GUI variants A/B using independent fresh condition-matched cohorts, the same scenario, goal and persona profiles, comparable fixture conditions and a declared sampling budget. Do not teach the variant or prior result to the same Tester. Show raw counts, conditions, sample size, variation and uncertainty; do not claim a causal or population effect beyond the design and observations. The PM prioritizes the worst supported transition and avoidable friction, identifies necessary vs removable steps, proposes evidence-linked simplification and tradeoffs, and repeats fresh validation against the same acceptance fixture after an approved correction. Compare before/after step counts, inputs, decisions, waits, understanding and detour-free completion only when observed; retain remaining uncertainties. Do not improve the simulated score by increasing retry tolerance or coaching the User.

Surface evidence while work is active through existing task/mail and BBS projections. Reconcile events with the accepted evaluation/fixture records; partial results must remain partial, and a late outcome from a retired attempt cannot become a new accepted result. Distill recurring evidence and owner decisions into the current issue/PR, whiteboard or canonical feature tree as appropriate. Keep enough unresolved acceptance evidence independently of conversation history. Retire eligible transient streams, screenshots and test logs after their required evidence is distilled, under the PM refactor's retention contract. No permanent transcript ledger or parallel acceptance state.

## From behavior to a simpler hypothesis

Product discovery is more than detecting friction in the planned implementation. Independent Users produce natural behavior and observations only; the separate Judge can compare recurring patterns, exceptions and contradictions across profiles, and ask whether an unexpected signal suggests a much simpler mechanism. A behavioral regularity is a candidate proxy, not a proven causal rule. The PM proposes the smallest useful mechanism, alternative explanations and designs, expected implementation and operating cost, supporting and contradictory evidence, applicability, likely false positives and false negatives, and a concrete test that could reject the hypothesis. Compare with the existing baseline and necessary product requirements rather than assuming that more implementation or more automation is better.

For example, repeated simulated starts and exits at an unnecessary intermediate selection may motivate testing a direct default entry that still allows the necessary explicit choice. Test the simpler variant in independent matched fresh cohorts, and verify deterministic scenario results and retained security/consent requirements. Record before/after observations and counterexamples, not predicted conversion. A signal such as unusually frequent clicks on social content can also inspire a question about the mechanism, but synthetic behavior or a simple correlation cannot establish the cause or justify a blanket content rule, automatic ban, security or moderation decision. Validate sensitive or consequential hypotheses with appropriate baseline and separately authorized real evidence before any owner decision. The PM makes a proposal with uncertainty, not an automatic product change.

## Resource and authorization boundary

Reuse the shared machine/account/allowance observations and the existing authorized worker/Brain selection policy. Use observed spare or lower-cost eligible allowance for suitable independent simulation, and a more capable eligible, separate Judge for difficult evidence synthesis where justified. No fixed model ranking by vendor. Respect shared weekly/monthly limits, reserves, unknown readings, project scope and concurrent work; capacity is not a permission or an obligation to launch. Bound repetitions and cost in the brief. Deduplicate by evaluation/attempt identity and reconcile uncertain submission or external effects before retry; do not duplicate work across PMs.

Only use an explicitly approved test environment and scope, with disposable synthetic data and controlled fixture interactions. Do not use real user accounts, credentials, financial transactions, payments, publication, order submission, messages to third parties, production data or irreversible actions. If the intended journey requires such steps, use an authorized inert fixture or stop and report what cannot be validated. Do not bypass native tool authorization, RH's project/action boundaries, existing owner approvals, M9 independent review or exact-head CI/merge checks. The owner must approve any later research with real participants or personal data. This module does not grant additional provider, tool, machine or browser permissions.

## MVP and acceptance (last module)

Start only after the PM refactor is independently accepted: stable Bot identity and project configuration, guide/index access, authoritative context, durable accepted-input/mail lifecycle, scoped native authorization relay, shared resource observations and current acceptance workflow. This design document alone is not evidence that any prerequisite works.

1. Use an existing need and one multi-feature journey from the real feature tree. Define two contrasting synthetic profiles and repeatable independent fixtures. Demonstrate a paper run with a deliberately undefined step and a genuine user-like stop. Include a known hidden-answer marker in the Judge's fixture and verify it is absent from the User context, workspace, tool outputs and read scope; inspect the recorded tool surface for disallowed reads. Confirm that no scenario, source, other tester transcript or Judge feedback crosses that boundary.
2. Use an approved disposable local application fixture with a known failing scenario, then correct its behavior. Independently verify that deterministic acceptance distinguishes both versions. Show separate GUI simulation evidence, a traceable pattern or conflicting observation and a concrete recommendation. Include an accessible but mildly confusing step with a valid path forward: a low-patience profile may abandon at the observed step, while a more patient profile may continue using normal visible controls. Deterministic fixtures must prove the first stop is retained as a valid observation, not forced to completion, retried automatically or scored as a Tester failure; a prohibited workaround cannot pass. Repeat with fresh sessions and compare only matching conditions.
3. Verify attempt correlation, isolation and reset, cancellation, unavailable resource, interruption and stale result with deterministic fixtures. A wrong project/attempt cannot consume another result and unknown submission cannot trigger automatic duplication. Show partial evidence honestly and no external side effects.
4. Rebuild a per-persona funnel from the recorded fixture, preserving entered, continued, help, retry, abandoned, completed and unknown/interrupted counts and denominators. Compare two independent matched cohorts without sharing the prior result or treating the synthetic rates as human conversion. Demonstrate a candidate simpler mechanism from a recurring observation, identify a counterexample and a falsification criterion, then compare it with the original fixture while retaining necessary requirements. A weak or contradictory signal must be reportable as inconclusive rather than forcing a proposal to pass. Demonstrate a PM report that names the exact feature/run evidence, distinguishes hypotheses and actual GUI checks, presents alternatives and tradeoffs, and routes an owner decision to its existing canonical source. Keep the tree schema unchanged, test that settled trace retirement does not lose required evidence, and show current BBS status from existing sources.

Use deterministic fakes to test contracts before any real model evaluation. Real synthetic model runs and real GUI acceptance are distinct gates, permitted only in approved environments with actual available capacity. Record which lanes and runtimes remain unverified. Follow the existing affected test/check requirements when implementation is authorized. Assess outcomes against observed baselines: accepted defects discovered before release, independently reproducible evidence, regression avoidance, resource cost/latency and owner decision usefulness. Do not set numerical targets or claim gains before measurement.

## Non-goals

- A permanent autonomous Tester Bot fleet; a new global manager, product database, persona registry, model runtime or project ledger.
- A market-research/consulting business, a real-user panel, conversion forecasts or demographic simulation presented as observed customer evidence.
- Unbounded automated GUI activity, real-account or financial operations, automatic paid calls, permission changes, new release/deploy authority or a Go rewrite.
- Implementation before the current RH refactor is stable. This PRD proposes the final module; it modifies no architecture model, feature-tree schema, code, installed runtime or user settings. Obtain a separate implementation plan and acceptance scope at that gate.
