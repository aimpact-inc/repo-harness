import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { pinNote } from '../../src/core/operator/whiteboard-edit';
import { readBoardText } from '../../src/core/operator/whiteboard';
import { decodePmChatMessage, decodePmNoteInput, pmNoteRequestId } from '../../src/core/board/mailbox';
import { decodePmThreadView } from '../../src/core/board/pm-input-result';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';
import type { VerifiedPmInputScope } from '../../src/effects/board/pm-input-scope';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { noteCandidates, noteFingerprint, verifiedDuePmNote } from '../../src/effects/operator/pm-note-wake';
import { readLegacyPmNoteSnapshot } from '../../src/effects/operator/legacy-pm-history';
import { legacyNoteQuoteDigest } from '../../src/core/board/pm-legacy-note-snapshot';
import { shortQuote } from '../../src/core/operator/pm-chat';
import { operatorStateDir } from '../../src/effects/operator/write-audit';

const now = '2027-01-01T00:00:00.000Z';
const original = pinNote(BOARD_TEXT, { on: 'P14', text: 'Ask two users.', when: '#12 merged' });
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'rh-pm-note-'));
  const env = { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, 'rh'), GH_REPO: 'other/repo' };
  const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
  const world = { body: original, issue: 41, current: true, fact: 'true', unavailable: false, change: null as (() => void) | null };
  const project: VerifiedPmInputScope = { registration_id: 'repo_fixture', github: 'owner/repo', default_branch: 'main', checkout: '/fixture', brains: [], scope,
    withCurrent(action) { return world.current ? action(scope) : null; } };
  const run: DevActivityProcessRunner = async (_command, argv, options) => {
    expect(options.env.GH_REPO).toBeUndefined();
    expect(options.env.GH_HOST).toBe('github.com');
    if (world.unavailable) return { ok: false, code: 'failed' };
    if (argv.some(arg => arg.startsWith('repos/owner/repo/issues?state=open&labels='))) return { ok: true, stdout: JSON.stringify([
      { number: world.issue, title: 'Direction', url: 'https://github.com/owner/repo/issues/' + world.issue, updated_at: now, body: world.body },
    ]) };
    expect(argv).toContain('repos/owner/repo/pulls/12');
    world.change?.();
    return { ok: true, stdout: world.fact };
  };
  return { home, env, scope, world, project, run };
}
test('only exact current canonical note and true merged condition qualify, without owner input impersonation', async () => {
  const f = fixture(), signal = new AbortController().signal;
  try {
    f.world.body = pinNote(original, { on: null, text: 'Other.', when: 'Somebody asks' });
    const notes = await noteCandidates(f.project, f.env, f.run, signal);
    expect(notes).toHaveLength(1);
    const note = notes[0]!;
    expect(note).toMatchObject({ source: 'note', board_issue: 41, note_id: 'N1' });
    expect(JSON.stringify(note)).not.toContain('Ask two users');
    expect(() => decodePmChatMessage(note as unknown as Record<string, unknown>)).toThrow();
    expect(decodePmNoteInput({ ...note, text: 'owner' })).toBeNull();
    const check = () => verifiedDuePmNote(f.project, note, f.env, f.run, signal);
    expect(await check()).toMatchObject({ state: 'due', note: { text: 'Ask two users.' } });
    f.world.fact = 'false'; expect(await check()).toEqual({ state: 'not_due' });
    f.world.fact = 'unexpected'; expect(await check()).toEqual({ state: 'unavailable' });
    f.world.fact = 'true'; f.world.unavailable = true; expect(await check()).toEqual({ state: 'unavailable' });
    f.world.unavailable = false; f.world.current = false; expect(await check()).toEqual({ state: 'unavailable' });
    f.world.current = true; f.world.issue = 42; expect(await check()).toEqual({ state: 'obsolete' });
    f.world.issue = 41; f.world.change = () => { f.world.body = original.replace('Ask two users.', 'Ask five users.'); };
    expect(await check()).toEqual({ state: 'obsolete' });
    f.world.body = BOARD_TEXT; f.world.change = null; expect(await check()).toEqual({ state: 'obsolete' });
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test('same source is one durable note receipt across retry/restart/config and clone changes, with distinct provenance', () => {
  const f = fixture();
  const store = new MailboxStore(':memory:');
  try {
    const note = { source: 'note' as const, board_issue: 41, note_id: 'N1', note_sha256: noteFingerprint(readBoardText(original).notes[0]!) };
    const id = pmNoteRequestId(f.scope.repository_id, note);
    expect(id).toMatch(/^[0-9a-f-]+$/);
    expect(pmNoteRequestId('102', note)).not.toBe(id);
    expect(pmNoteRequestId('101', { ...note, board_issue: 42 })).not.toBe(id);
    expect(pmNoteRequestId('101', { ...note, note_sha256: 'sha256:' + 'b'.repeat(64) })).not.toBe(id);
    expect(store.hasPmNote(f.scope, note)).toBe(false);
    const seen = store.acceptPmInput(f.scope, id, canonicalize(note), now)!;
    expect(store.hasPmNote(f.scope, note)).toBe(true);
    expect(store.acceptPmInput(f.scope, id, canonicalize(note), now)).toEqual(seen);
    expect(decodePmThreadView(store.readPmThread(f.scope, null))?.entries).toMatchObject([
      { source: 'note', prompt: 'Whiteboard note N1 condition observed', quotes: ['N1'] },
    ]);
    expect(store.claimPmInput(f.scope, randomUUID())).not.toBeNull();
    store.recoverPmInputs();
    expect(store.readPmInput(f.scope, id)?.state).toBe('unknown');
    expect(store.claimPmInput(f.scope, randomUUID())).toBeNull();
    const changed = { ...f.scope, config_revision: 'sha256:' + 'f'.repeat(64) };
    expect(store.hasPmNote(changed, note)).toBe(true);
    expect(store.acceptPmInput(changed, id, canonicalize(note), now)?.state).toBe('unknown');
    expect(store.hasPmNote({ ...changed, repo_key: 'different' }, note)).toBe(true);
    expect(store.acceptPmInput({ ...changed, repo_key: 'different' }, id, canonicalize(note), now)).toBeNull();
  } finally { store.close(); rmSync(f.home, { recursive: true, force: true }); }
});

test('exact legacy snapshot transfers once into scoped inbox; suppressed attempt remains after old file disappears or changes',()=>{
  const f=fixture(),db=join(f.home,'mail.sqlite');
  let store=new MailboxStore(db);
  try{
    const note=readBoardText(original).notes[0]!;
    const oldQuote=legacyNoteQuoteDigest(shortQuote({id:note.id,title:note.text}));
    const newQuote=legacyNoteQuoteDigest(shortQuote({id:note.id,title:'Edited reminder'}));
    const source={source:'note' as const,board_issue:41,note_id:note.id,note_sha256:noteFingerprint(note)};
    const directory=join(operatorStateDir(f.env),'pm-chat','repo_fixture','owner__repo');
    mkdirSync(directory,{recursive:true});const file=join(directory,'turns.json');
    const read=()=>readLegacyPmNoteSnapshot(f.project,f.env);
    const absent=read()!;expect(absent.source_state).toBe('absent');
    expect(absent.attempted_note_sha256).toEqual([]);
    expect(store.prepareLegacyNoteSnapshot(f.scope,read)).toBeNull(); // no active route
    expect(store.activatePmInbox(f.scope)).toBe(true);
    expect(store.acceptPmCanonicalNote(f.scope,source,oldQuote,now)).toBeNull(); // missing proof
    writeFileSync(file,'{not json');expect(store.prepareLegacyNoteSnapshot(f.scope,read)).toBeNull();
    const turn={turn_id:randomUUID(),at:now,source:'note',quotes:[shortQuote({id:note.id,title:note.text})],
      prompt:note.text,state:'running',reply:'',tool:null,changes:[]};
    writeFileSync(file,JSON.stringify([turn]));expect(store.prepareLegacyNoteSnapshot(f.scope,read)).toBeNull();
    writeFileSync(file,JSON.stringify([{...turn,state:'failed',effect_status:'unknown'}]));expect(store.prepareLegacyNoteSnapshot(f.scope,read)).toBeNull();
    const originalBytes=JSON.stringify([{...turn,state:'failed'}]);writeFileSync(file,originalBytes);
    const exact=read()!;expect(exact.source_state).toBe('present');
    expect(exact.attempted_note_sha256).toEqual([oldQuote]);
    expect(JSON.stringify(exact)).not.toContain(note.text);
    expect(store.prepareLegacyNoteSnapshot(f.scope,()=>({...exact,repository_id:'202'}))).toBeNull();
    expect(store.prepareLegacyNoteSnapshot(f.scope,()=>({...exact,repo_key:'foreign'}))).toBeNull();
    expect(store.prepareLegacyNoteSnapshot({...f.scope,repo_key:'foreign'},read)).toBeNull();
    expect(store.prepareLegacyNoteSnapshot(f.scope,read)).toEqual(exact);
    expect(readFileSync(file,'utf8')).toBe(originalBytes); // no raw retirement
    expect(store.hasPmNote(f.scope,source)).toBe(false); // history not fake receipt
    expect(store.acceptPmCanonicalNote(f.scope,source,oldQuote,now)).toBeNull();
    store.close();store=new MailboxStore(db);
    rmSync(file);expect(store.prepareLegacyNoteSnapshot(f.scope,()=>{throw new Error('old file must not be read');})).toEqual(exact);
    writeFileSync(file,'{broken after transfer');expect(store.prepareLegacyNoteSnapshot(f.scope,()=>{throw new Error('old file must not be read');})).toEqual(exact);
    expect(store.acceptPmCanonicalNote(f.scope,source,oldQuote,now)).toBeNull();
    const edited={...source,note_sha256:noteFingerprint({...note,text:'Edited reminder'})};
    const receipt=store.acceptPmCanonicalNote(f.scope,edited,newQuote,now);
    expect(receipt?.state).toBe('queued');
    expect(store.acceptPmCanonicalNote(f.scope,edited,newQuote,now)).toEqual(receipt);
    expect(store.readPmThread(f.scope,null).entries).toHaveLength(1);
    expect(store.readLegacyNoteSnapshot(f.scope)).toEqual(exact);
    const nextPM={...f.scope,pm_id:'replacement',config_revision:'sha256:'+'f'.repeat(64)};
    expect(store.prepareLegacyNoteSnapshot(nextPM,()=>{throw new Error('old source read across PM replacement');})).toEqual(exact);
    expect(store.acceptPmCanonicalNote(nextPM,source,oldQuote,now)).toBeNull();
    expect(store.readLegacyNoteSnapshot({...f.scope,repo_key:'foreign'})).toBeNull();
  }finally{store.close();rmSync(f.home,{recursive:true,force:true});}
});
