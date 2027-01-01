// The whiteboard remains the authority. A met note is an observation, not an owner instruction.
import { join } from 'node:path';
import { isRecord } from '../../core/evidence/is-record';
import { decodePmChatView, PM_CHAT_PROTOCOL, PM_CHAT_VIEW_KIND, shortQuote } from '../../core/operator/pm-chat';
import { readPrivateFile } from '../terminal/notify-read';
import { operatorStateDir } from './write-audit';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { decodePmNoteInput, type PmNoteInput } from '../../core/board/mailbox';
import { readBoardText, type BoardNote } from '../../core/operator/whiteboard';
import { noteFacts, type NoteFact } from '../../core/operator/whiteboard-note';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { repoHarnessHome } from '../repo-harness-home';
import { verifiedPmInputScope, type VerifiedPmInputScope } from '../board/pm-input-scope';
import { GH_TIMEOUT_MS, ghChildEnv, readDirectionBoard } from './direction-collector';
import { withoutRepositorySelectingGitEnv } from '../git/runner';
import { replaceObservation, startObservationLoop } from '../observation-loop';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';
import { githubGet } from './github-read';
import { readPmCanonicalWork } from './pm-work-source';
import { priorDispatchClaimProofs } from './pm-tool-audit';
import type { StartedMailboxService } from '../board/mailbox-service';

export const noteFingerprint = (note: BoardNote) => sha256Prefixed(canonicalize({ id: note.id, on: note.on, text: note.text, when: note.when }));
const sourceEnv = (env: NodeJS.ProcessEnv) => {
  const clean = ghChildEnv(withoutRepositorySelectingGitEnv(env));
  delete clean.GH_REPO;
  clean.GH_HOST = 'github.com';
  return clean;
};

async function board(project: VerifiedPmInputScope, env: NodeJS.ProcessEnv, run: DevActivityProcessRunner, signal: AbortSignal) {
  const read = await readDirectionBoard({ id: project.registration_id, github: project.github, env: sourceEnv(env), run, signal, now: new Date() });
  if (read.state !== 'ready') return null;
  try { return { issue: read.snapshot.issue.number, notes: readBoardText(read.snapshot.issue.body).notes }; }
  catch { return null; }
}

async function holds(project: VerifiedPmInputScope, fact: NoteFact, env: NodeJS.ProcessEnv, run: DevActivityProcessRunner, signal: AbortSignal): Promise<boolean | null> {
  const [path, jq] = fact.kind === 'released' ? [`releases/tags/${fact.tag}`, '.draft == false']
    : fact.kind === 'merged' ? [`pulls/${fact.number}`, '.merged == true']
      : [`issues/${fact.number}`, '.state == "closed"'];
  const result = await run('gh', ['api', '--hostname', 'github.com', `repos/${project.github}/${path}`, '--jq', jq],
    { cwd: repoHarnessHome(env), env: sourceEnv(env), timeout_ms: GH_TIMEOUT_MS, signal });
  if (signal.aborted || !result.ok) return null;
  return result.stdout.trim() === 'true' ? true : result.stdout.trim() === 'false' ? false : null;
}

export type DueNote = { readonly state: 'due'; readonly note: BoardNote } | { readonly state: 'obsolete' | 'not_due' | 'unavailable' };
function matchingNote(current: Awaited<ReturnType<typeof board>>, input: PmNoteInput) {
  if (!current || current.issue !== input.board_issue) return null;
  const note = current.notes.find(n => n.id === input.note_id);
  return note && noteFingerprint(note) === input.note_sha256 ? note : null;
}

/** Check exact current source before and after the GitHub observations. No cached board fallback. */
export async function verifiedDuePmNote(project: VerifiedPmInputScope, input: PmNoteInput, env: NodeJS.ProcessEnv, run: DevActivityProcessRunner, signal: AbortSignal): Promise<DueNote> {
  try {
    if (signal.aborted || project.withCurrent(() => true) !== true) return { state: 'unavailable' };
    const before = await board(project, env, run, signal);
    if (!before || signal.aborted) return { state: 'unavailable' };
    const note = matchingNote(before, input);
    if (!note) return { state: 'obsolete' };
    const facts = note.when === null ? null : noteFacts(note.when);
    if (facts === null) return { state: 'obsolete' };
    for (const fact of facts) {
      if (signal.aborted) return { state: 'unavailable' };
      const result = await holds(project, fact, env, run, signal);
      if (result === null) return { state: 'unavailable' };
      if (!result) return { state: 'not_due' };
    }
    const after = await board(project, env, run, signal);
    if (!after || signal.aborted || project.withCurrent(() => true) !== true) return { state: 'unavailable' };
    const exact = matchingNote(after, input);
    return exact ? { state: 'due', note: exact } : { state: 'obsolete' };
  } catch { return { state: 'unavailable' }; }
}

export async function noteCandidates(project: VerifiedPmInputScope, env: NodeJS.ProcessEnv, run: DevActivityProcessRunner, signal: AbortSignal): Promise<readonly PmNoteInput[]> {
  const current = await board(project, env, run, signal);
  if (!current || signal.aborted) return [];
  return current.notes.flatMap(note => {
    if (note.when === null || noteFacts(note.when) === null) return [];
    const input = decodePmNoteInput({ source: 'note', board_issue: current.issue, note_id: note.id, note_sha256: noteFingerprint(note) });
    return input === null ? [] : [input];
  });
}

/**
 * Seed cutover only: do not re-execute existing legacy note attempts. No old
 * history is imported, rewritten or made an authority for new decisions.
 * Unreadable records require explicit reconciliation before background intake.
 */
export function legacyNoteUnattempted(project: VerifiedPmInputScope, note: BoardNote, env: NodeJS.ProcessEnv): boolean {
  try {
    const key = join(project.registration_id, project.github.toLowerCase().replace('/', '__'));
    const text = readPrivateFile(join(operatorStateDir(env), 'pm-chat', key, 'turns.json'), 8 * 1024 * 1024);
    if (text === null) return true;
    const raw: unknown = JSON.parse(text);
    if (!Array.isArray(raw)) return false;
    const active = raw.find(turn => isRecord(turn) && turn.state === 'running');
    const view = decodePmChatView({ protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_VIEW_KIND,
      repository_id: project.registration_id, active_turn: isRecord(active) ? active.turn_id : null, turns: raw });
    // Any attempted note may have effects. Do not use the previous retry counter.
    const quote = shortQuote({ id: note.id, title: note.text });
    return !view.turns.some(turn => turn.source === 'note' && turn.quotes.some(each => each.id === quote.id && each.title === quote.title));
  } catch { return false; }
}

/** This producer is owned by the existing Supervisor and only admits verified canonical observations. */
export function startPmNoteWake(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly hasPmNote: StartedMailboxService['hasPmNote'];
  readonly acceptPmNote: StartedMailboxService['acceptPmNote'];
  readonly activatePmInbox?: StartedMailboxService['activatePmInbox'];
  readonly pmSources?: StartedMailboxService['pmSources'];
  readonly run_process?: DevActivityProcessRunner;
  readonly interval_ms?: number;
}) {
  const run = options.run_process ?? runDevActivityProcess;
  const env = sourceEnv(options.env);
  const loop = startObservationLoop<null, 'pm_note_watch_failed'>({
    cycle: async ({ signal }) => {
      for (const entry of readRepoHarnessRegistryStrictSnapshot({ env }).repos) {
        if (signal.aborted) break;
        if (entry.accessMode !== 'read_write') continue;
        try {
          const project = await verifiedPmInputScope(entry.id, env, signal);
          if (!project) continue;
          // This existing Supervisor project observation also establishes new
          // logical inbox routes. Old active/unread native recipients refuse
          // cutover rather than sharing two writers.
          if (options.activatePmInbox && !(await options.activatePmInbox(entry.id, signal))) continue;
          if(options.pmSources){
            try{
              const workers=options.pmSources.workers(project);
              if(workers.length){
                const facts=await readPmCanonicalWork({project,workers,env,get:githubGet(env,run),verifyPrior:proofs=>options.pmSources!.verifyPrior(project,proofs),gh:async argv=>{
                  if(signal.aborted||project.withCurrent(()=>true)!==true)return {status:null,stdout:''};
                  const result=await run('gh',argv,{cwd:project.checkout,env,timeout_ms:GH_TIMEOUT_MS,signal});
                  return {status:result.ok&&!signal.aborted&&project.withCurrent(()=>true)===true?0:null,stdout:result.ok?result.stdout:''};
                }},signal);
                if(!signal.aborted)options.pmSources.admit(project,facts);
              }
            }catch{/* Unavailable work facts do not block independent note facts. */}
          }
          for (const note of await noteCandidates(project, env, run, signal)) {
            if (signal.aborted) break;
            const exists = project.withCurrent(scope => options.hasPmNote(scope, note));
            if (exists !== false) continue;
            const due = await verifiedDuePmNote(project, note, env, run, signal);
            if (due.state === 'due' && !signal.aborted && legacyNoteUnattempted(project, due.note, env)) await options.acceptPmNote(entry.id, project.scope, note, signal);
          }
        } catch { /* No stale source or cross-repository fallback. */ }
      }
      return { state: 'observed', value: null };
    },
    keep: replaceObservation, failure: 'pm_note_watch_failed', interval_ms: options.interval_ms ?? 10 * 60_000,
  });
  let pendingWake=false;
  let closed=false;
  const wake=()=>{
    if(closed||pendingWake)return;
    pendingWake=true;
    void loop.settled().then(()=>{pendingWake=false;if(!closed)loop.wake();});
  };
  return { settled:loop.settled,wake,wakeBoard:(registrationId:string,claims:readonly string[])=>{if(claims.some(claim=>priorDispatchClaimProofs(registrationId,[claim],options.env)!==null))wake();},close:()=>{closed=true;return loop.close();} };
}
