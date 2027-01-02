import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { pinNote } from '../../src/core/operator/whiteboard-edit';
import { readBoardText } from '../../src/core/operator/whiteboard';
import { LEGACY_PM_RECOVERY_PROMPT, decodePmChatMessage, decodePmNoteInput, pmNoteRequestId } from '../../src/core/board/mailbox';
import { decodePmThreadView } from '../../src/core/board/pm-input-result';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';
import type { VerifiedPmInputScope } from '../../src/effects/board/pm-input-scope';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { noteCandidates, noteFingerprint, verifiedDuePmNote } from '../../src/effects/operator/pm-note-wake';
import { shortQuote } from '../../src/core/operator/pm-chat';
import { operatorStateDir } from '../../src/effects/operator/write-audit';

const now = '2027-01-01T00:00:00.000Z';
const original = pinNote(BOARD_TEXT, { on: 'P14', text: 'Ask two users.', when: '#12 merged' });
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'rh-pm-note-'));
  const env = { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, 'rh'), GH_REPO: 'other/repo' };
  const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
  const world = { body: original, issue: 41, current: true, fact: 'true', unavailable: false, change: null as (() => void) | null };
  const project: VerifiedPmInputScope = {kind:'github', registration_id: 'repo_fixture', github: 'owner/repo', default_branch: 'main', checkout: '/fixture', brains: [], scope,
    withCurrent(action) { return world.current ? action(scope) : null; },
    async readObservationCurrent(read) { return world.current ? read(scope) : null; } };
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

test('current canonical note intake ignores retired history files and preserves their bytes',()=>{
  const f=fixture(),db=join(f.home,'mail.sqlite');let store=new MailboxStore(db);
  try {
    const note=readBoardText(original).notes[0]!;
    const source={source:'note' as const,board_issue:41,note_id:note.id,note_sha256:noteFingerprint(note)};
    const directory=join(operatorStateDir(f.env),'pm-chat','repo_fixture','owner__repo');
    mkdirSync(directory,{recursive:true});const file=join(directory,'turns.json');
    writeFileSync(file,'unreadable historical data');
    expect(store.activatePmInbox(f.scope,now)).toBe(true);
    expect(store.readPmMailboxRoute(f.scope).state).toBe('logical_active');
    // Current v2 installations may already contain unused old columns. Preserve
    // their historical bytes; they must not hold new canonical NOTE input.
    store.close();
    const prior=new Database(db);prior.exec("ALTER TABLE pm_inboxes ADD COLUMN legacy_recovery_pending INTEGER NOT NULL DEFAULT 1; ALTER TABLE pm_inboxes ADD COLUMN cutover_receipt TEXT; UPDATE pm_inboxes SET cutover_receipt='old receipt';");prior.close();
    store=new MailboxStore(db);
    expect(store.hasPmNote(f.scope,source)).toBe(false);
    const receipt=store.acceptPmCanonicalNote(f.scope,source,now);expect(receipt?.state).toBe('queued');
    expect(store.acceptPmCanonicalNote(f.scope,source,now)).toEqual(receipt);
    expect(store.acceptPmCanonicalNote({...f.scope,repo_key:'foreign'},source,now)).toBeNull();
    store.close();store=new MailboxStore(db);
    expect(store.hasPmNote(f.scope,source)).toBe(true);
    expect(readFileSync(file,'utf8')).toBe('unreadable historical data');
    store.close();const preserved=new Database(db,{readonly:true});
    expect(preserved.query('SELECT legacy_recovery_pending,cutover_receipt FROM pm_inboxes').get()).toEqual({legacy_recovery_pending:1,cutover_receipt:'old receipt'});
    preserved.close();store=new MailboxStore(db);
  }finally{store.close();rmSync(f.home,{recursive:true,force:true});}
});
