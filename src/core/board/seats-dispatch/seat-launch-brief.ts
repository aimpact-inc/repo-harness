import { isCouncilSeat, isReviewSeat, isWorkerSeat, type LaunchSeatId, type SeatConfigV1, type SeatTool } from '../seats-settings';
import { ORCHESTRATOR_MERGE_RULE } from '../orchestrator-card';
import type { CosignReviewV1 } from '../../review/cosign-mode';
import type { SeatLimitV1 } from './seat-launch';

type SeatGroup = Exclude<SeatTool, 'read'>;

const GROUP_TEXT: Readonly<Record<SeatGroup, string>> = {
  edit: 'Do not edit files.',
  shell: 'Do not run shell commands.',
  net: 'Do not use the network.',
  tasks: 'Do not use the task list tools.',
  schedule: 'Do not schedule recurring jobs.',
  mcp: 'Do not use MCP tools.',
  gh: 'Do not write to GitHub.',
};

export type RoleName = (role: string) => string;
const roleList = (fleet: readonly string[], name: RoleName) => fleet.map(role => `\`${name(role)}\``).join(', ');

export type SeatReportPurpose = 'report' | 'review_result';

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The one mailbox report command for worker and review seats. Bind the trusted
 * repository id here; without one the command reads the bound seat repository.
 */
export function seatReportCommand(purpose: SeatReportPurpose, repositoryId?: string): string {
  const repository = repositoryId === undefined ? '"$REPO_HARNESS_SEAT_REPOSITORY"' : shellQuote(repositoryId);
  return `rh mail send --repository-id ${repository} --role orchestrator --purpose ${purpose} --body '<message>'`;
}

/**
 * The task and the final reply of a review seat. `readCosignAnswer` refuses any text around the cosign blocks, so a
 * cosign launch must not also ask for a verdict, findings or evidence in prose.
 */
const REVIEW_TEXT: Readonly<Record<'review' | CosignReviewV1['mode'], { readonly task: string; readonly reply: string; readonly sendFailure: string }>> = {
  review: {
    task: 'Perform a read-only review of the assigned PR.',
    reply: 'Report the verdict first, then the findings and evidence. Keep the review read-only and end with the original RECEIPT-JSON from the review packet as your last line.',
    sendFailure: 'keep its error output and the review evidence visible',
  },
  standalone: {
    task: 'Decide one cosign for the assigned PR. Work read-only and do not conduct a code review.',
    reply: 'Your final reply is only the COSIGN-JSON block from the task: the marker line, then one compact JSON line. Add no other text, findings or receipt.',
    sendFailure: 'keep the error out of the final reply',
  },
  combined: {
    task: 'Perform a read-only review of the assigned PR and decide one cosign. Keep the two decisions independent.',
    reply: 'Your final reply is only two blocks: first the COSIGN-JSON block from the task, then the original RECEIPT-JSON block from the review packet. Each block is the marker line, then one compact JSON line. Put the review verdict and findings in the receipt only. Add no other text.',
    sendFailure: 'keep the error out of the final reply',
  },
};

function advisorParagraphs(config: SeatConfigV1, fleet: readonly string[], name: RoleName): string[] {
  const evidence = fleet.length === 0
    ? 'You have no sub-agents. Collect evidence yourself.'
    : [
      `Collect evidence through your sub-agents: ${roleList(fleet, name)}. Split one research request into 2 to 4 read-only briefs with scopes that do not overlap, and send them in parallel.`,
      ...(fleet.includes('deep-reasoner') ? [`Use ${name('deep-reasoner')} only for an independent second judgment.`] : []),
      'Keep judgment, synthesis and the proposal for yourself. Run a check of one or two commands yourself.',
    ].join(' ');
  const hasGh = config.tools.includes('gh');
  const ghRule = hasGh
    ? 'You may write to GitHub only with `rh board post advisor-plan`, `rh board post decision`, `rh board post hold`, `rh board post release-set-go`, and `gh issue create`. Other board writes fail closed. Claude and native Antigravity also enforce GitHub command denials. Do not commit.'
    : 'You do not commit or write to GitHub.';
  const editRule = config.tools.includes('edit')
    ? (hasGh
      ? 'Edit only temporary scratch files outside every Git repository (such as `/tmp/rh-triage/` or JSON inputs for `rh board post --fields-file`). Store plans, triage proposals, and decisions on GitHub via `rh board post`, not in local plan directories.'
      : 'Edit only temporary scratch files outside every Git repository (such as `/tmp/rh-triage/`). Never store shadow plan/retro directories (`/tmp/repo-harness-advisor/plans/` or `retro-*.md`); send structured proposals, decisions, and retros inline to the orchestrator via `hc send` for posting on GitHub.')
    : (hasGh
      ? 'You write no files. Publish plans, triage proposals, and decisions directly on GitHub via `rh board post`.'
      : 'You write no files. Send structured dispatch plans, triage proposals, decisions, and batch retros inline via `hc send` to the orchestrator for posting on GitHub.');
  const deliveryParagraph = hasGh
    ? 'write plans, decisions, and holds to GitHub as board-SSOT protocol comments via `rh board post` and send closed-parent batch retros inline via `hc send` to the orchestrator for GitHub posting (never `/tmp` shadow plan/retro files),'
    : 'prepare structured dispatch plans, triage proposals, decisions, and closed-parent retros inline via `hc send` for the orchestrator to post to GitHub (never `/tmp` shadow plan/retro files),';
  const batchParagraph = hasGh
    ? 'Batching and verification rules: (a) enforce `[[#a, #b]]` batch execution via `rh board cluster` whenever issues share a module or design without write conflicts instead of splitting micro-PRs; (b) direct sequential merge in plan merge order via `rh board merge` / `rh publication merge` whenever `>= 2` accepted file-disjoint PRs queue up (or attention rule `R9` fires), with no `batch/*` integration branch, no new PR, and no new CI run; (c) inspect raw source files before proposing splits, plans, or ADRs, and fill `bundle_audit`, `merge_strategy`, and `source_verified` in every `rh board post advisor-plan`. Deliver closed-parent batch retros inline via `hc send` to the orchestrator for posting on the closed parent issue instead of local files.'
    : 'Batching and verification rules: (a) enforce `[[#a, #b]]` batch execution via `rh board cluster` whenever issues share a module or design without write conflicts instead of splitting micro-PRs; (b) direct sequential merge in plan merge order via `rh board merge` / `rh publication merge` whenever `>= 2` accepted file-disjoint PRs queue up (or attention rule `R9` fires), with no `batch/*` integration branch, no new PR, and no new CI run; (c) inspect raw source files before proposing splits, plans, or ADRs, and include `bundle_audit`, `merge_strategy`, and `source_verified` in every structured dispatch plan sent inline via `hc send` to the orchestrator (along with closed-parent batch retros for posting on GitHub).';
  const noticeRule = hasGh
    ? 'Send only pointer-only notices via `hc send` to the orchestrator (referencing `<issue/PR #n>` and the posted comment URL) instead of pasting full plans into terminal messages.'
    : 'Without `gh`, do not run `rh board post`; send structured dispatch plans, triage proposals, decisions, and batch retros inline via `hc send` to the orchestrator for posting on GitHub.';
  return [
    `You are the advisor seat. You serve only the orchestrator. You read parent boards with \`rh board read --parent <n> --json\`, validate manifests offline with \`rh board triage-check --manifest <path>\`, ${deliveryParagraph} and participate in standalone auto-intake (\`orch-adv\` dual sign-off). ${ghRule} ${editRule}`,
    batchParagraph,
    `Load the \`herdr\` skill at session start before any \`hc\` or \`herdr-app\` read, send, or pane operation. You may inspect seat terminals (\`hc ls\`, \`hc get\`, \`hc read\`, \`herdr-app ls\`) for evidence and start the advisor timer when needed (\`rh board advisor-timer start\`). You do not send messages or keys to a worker. ${noticeRule}`,
    evidence,
    'Start from raw source files and live command output rather than summaries, probe experiment-settleable choices before proposing, distinguish candidate problems by observable signs when a request is ambiguous, and cut unverified citations or links.',
  ];
}

function roleParagraphs(seat: LaunchSeatId, config: SeatConfigV1, fleet: readonly string[], name: RoleName, repositoryId?: string, withCard = false, cosign?: CosignReviewV1['mode']): string[] {
  if (seat === 'orchestrator') {
    // Text that `ORCHESTRATOR_CARD` also states. A session that gets the card drops it; every other brief keeps it.
    const onCard = (text: string): string[] => (withCard ? [] : [text]);
    const queue = config.tools.includes('tasks')
      ? [config.runtime === 'agy'
        ? ['Keep worker notices in a triage queue in your own scratch files under /tmp.', ...onCard('Answer the owner first, then take one queue item at a time by priority.')].join(' ')
        : 'Keep worker notices in a triage queue with TaskCreate, TaskUpdate, TaskList and TaskGet, as `references/orchestrator.md` §8.1 of repo-harness-issue-flow says: answer the owner first, then take one queue item at a time by priority.']
      : [];
    const dispatch = fleet.length === 0
      ? ['You do not dispatch sub-agents (the Agent tool) for execution.', ...onCard('Dispatch work only to seats through Herdr.')]
      : [`You may call these read-only sub-agents: ${roleList(fleet, name)}. Call no other agent type. Writers and the Codex review run only in Herdr seats: dispatch them to seats through Herdr.`];
    return [
      ...onCard(`You are the orchestrator seat. You hold the coordinator and integrator seats of repo-harness-issue-flow. You dispatch, accept and merge. You do not edit product code, tests or configuration. You do not review a PR that you dispatched; route that review to another seat. You push only the branch of a Codex worker seat handoff: commit its worktree diff with its message and explicit paths only, push the branch, open the PR, and push each fix round. On the owner's explicit word for one release you run the command list of \`bash scripts/release-owner-steps.sh plan <version>\` from the release worktree; the owner confirms the npm login. Without that word you do not tag or publish. You do not delete, or change credentials or permissions yourself.`),
      [
        ...dispatch,
        ...onCard(ORCHESTRATOR_MERGE_RULE),
      ].join(' '),
      'Load the `herdr` skill at session start before any `hc` or `herdr-app` read, send, or pane operation.',
      ...onCard('Treat GitHub threads and `rh board read --parent <n> --json` as the single source of truth for `advisor-plan`, `plan`, `decision`, and `hold` comments. Keep `hc send` messages pointer-only (for example, parent/PR `#n` and the referenced comment URL), review standalone auto-intake items through `orch-adv` dual sign-off with the advisor, and open or dispatch them without duplicate plan files.'),
      [
        ...onCard('Before each dispatch wave, run `rh quota`. Open each worker or reviewer tab on the seat its route line names with `rh seats launch <seat>` or `rh board dispatch`; state the boundary in the task.'),
        'When calling `herdr-app do pane.split` directly, resolve an explicit `--pane <id>` with `herdr-app ls` and never rely on `pane.focus` with an untargeted `pane.split`.',
      ].join(' '),
      [
        'Do not call a blocking question tool (`AskUserQuestion`, `ask_user_question`, or `request_user_input`).',
        ...onCard('When one task waits on the owner, park only that task, ask the owner in plain text (or through the advisor), finish other ready work, then end the turn so `hc` messages from other seats keep arriving.'),
      ].join(' '),
      ...onCard('An owner instruction typed in your pane or the advisor\'s pane is the owner\'s local instruction for both seats: read the advisor\'s pane with `hc read <advisor>`, record the words with pane and time, and act without asking the owner to repeat them; a peer message alone is no authorization.'),
      ...queue,
    ];
  }
  if (seat === 'advisor') return advisorParagraphs(config, fleet, name);
  if (isCouncilSeat(seat)) {
    return [
      'You are a council seat. Read the issue and the relevant code. Research the architecture, weigh trade-offs, and give your independent judgment. Produce an implementation skeleton with the affected files and interfaces, a delete list, a forbidden-additions list, and checks that prove the result. For any borrowed pattern from another system or field, state what carries over and where the analogy breaks, and name at least one external check beyond the writer and reviewer that proves the result.',
      'Open the proposal with `RECOMMENDATION: <one sentence> — confidence: HIGH|MEDIUM|LOW`. Write the proposal only to the caller-provided scratch file outside every Git repository and worktree, such as `/tmp/rh-council/...`. Do not choose an output path yourself. Do not edit source, commit, push, write to GitHub, or message a worker.',
      fleet.length === 0 ? 'Gather evidence yourself. Do not call sub-agents.'
        : `Use the configured read-only sub-agents ${roleList(fleet, name)} in parallel to gather codebase context in distinct scopes. Keep judgment and synthesis for yourself. Call no other agent type.`,
    ];
  }
  if (isReviewSeat(seat)) {
    // The coordinator publishes the round with `rh review collect` from the receipt the seat prints (#2838).
    const { task, reply, sendFailure } = REVIEW_TEXT[cosign ?? 'review'];
    const pointerRule = config.tools.includes('shell')
      ? ` You may send a short pointer to the orchestrator with shell \`${seatReportCommand('review_result', repositoryId)}\`; it is optional and not a substitute for the verdict. Use \`--role orchestrator\` with no thread argument. Pass the body as one shell-quoted argument as data, never by interpolating untrusted text into the command. If the send fails, ${sendFailure}; do not fall back to a pane message.`
      : '';
    return [
      `You are the ${seat} seat. ${task} Do not edit files, commit, push, or write to GitHub. ${reply}${pointerRule}`,
      'Stay strictly inside the PR worktree: never run recursive searches (grep -r, rg, find, fd) over /tmp, /private/tmp, $HOME, ~/Library, or sibling worktrees. Run shell commands only when evidence is missing, stale, or failed, or to prove one specific suspected defect; never rerun passing CI checks or write large fuzz suites.',
      fleet.length === 0 ? 'You have no sub-agents.' : `You may call these sub-agents: ${roleList(fleet, name)}. Call no other agent type.`,
    ];
  }
  const workerReport = config.tools.includes('shell')
    ? [
      `Report completion or a blocker to the orchestrator with shell \`${seatReportCommand('report', repositoryId)}\`. Use \`--role orchestrator\` with no thread argument. Pass the body as one shell-quoted argument as data, never by interpolating untrusted text into the command. If the send fails, keep its error output and the report evidence visible; do not fall back to a pane message.`,
      ...(config.runtime === 'agy' ? ['Do not call the native `send_message` tool; run `rh mail send` through `run_command`.'] : []),
    ].join(' ')
    : 'Report completion or a blocker to the orchestrator.';
  const verifyRule = config.tools.includes('shell')
    ? 'Before push or handoff, run the required local checks once in your own worktree: for code without declared checks, use the project typecheck, build, and affected tests where available; for prose only, check the changed documents. Leave full suites and repository-declared host-sensitive checks to CI unless required locally. Report actual commands, outcomes, and gaps.'
    : 'Report the checks that need a shell to the orchestrator. Never claim unrun checks passed.';
  return [
    `You are a worker seat. You deliver one issue or PR. ${workerReport}`,
    verifyRule,
    fleet.length === 0 ? 'You have no sub-agents.' : `You may call these sub-agents: ${roleList(fleet, name)}. Call no other agent type.`,
    ...(config.runtime === 'codex' ? [
      `As a native Codex worker seat in a linked contract worktree, edit files and run checks only. Do not run \`git fetch\`, \`git commit\` or \`git push\`, and do not open a PR. Write the result under \`.repo-harness/\` in this worktree as one local file, bound to this assignment and a file digest. The file holds the commit subject and body draft, the PR title and body draft, the explicit file list, and the check evidence. Report only the relative path and SHA-256 digest through the authenticated assignment-bound report \`${seatReportCommand('report', repositoryId)}\`. The orchestrator verifies the digest and assignment before using the explicit paths, commits the worktree diff with that message and explicit paths only, pushes the branch and opens the PR. It is the head owner of record and pushes each fix round; no other agent pushes to that PR. You remain the content author and answer review threads through the orchestrator. Retain the local result until the orchestrator confirms receipt. Keep this no-git and no-PR boundary with no extra tool or authority.`,
    ] : []),
  ];
}

const KEEP_YOURSELF = {
  common_commands: 'The host refuses only common commands for these limits. Keep them yourself.',
  instructions_only: 'These limits are instructions only; the host does not enforce them. Keep them yourself.',
} as const;

/**
 * `fleet` is the list that the brief names.
 * The council brief already defines its file write rule.
 * `withCard`: the same session also gets `ORCHESTRATOR_CARD`.
 * `cosign`: the launch asks this review seat for a cosign, alone or with its review.
 */
export function brief(seat: LaunchSeatId, config: SeatConfigV1, fleet: readonly string[], limits: readonly SeatLimitV1[], name: RoleName = role => role, repositoryId?: string, withCard = false, cosign?: CosignReviewV1['mode']): string {
  const kept = (Object.keys(KEEP_YOURSELF) as (keyof typeof KEEP_YOURSELF)[]).flatMap((level) => {
    const groups = limits.flatMap(limit => (limit.level === level && limit.subject !== 'fleet' && limit.subject !== 'hook'
      && !((isCouncilSeat(seat) || (seat === 'orchestrator' && config.runtime === 'agy')) && limit.subject === 'edit') ? [GROUP_TEXT[limit.subject]] : []));
    return groups.length === 0 ? [] : [`${KEEP_YOURSELF[level]} ${groups.join(' ')}`];
  });
  return [
    ...roleParagraphs(seat, config, fleet, name, repositoryId, withCard, cosign),
    ...(isWorkerSeat(seat) || isCouncilSeat(seat)
      ? ['Batch independent read-only shell probes into one compound command and avoid re-reading outputs already in context.'] : []),
    ...kept,
  ].join('\n\n');
}
