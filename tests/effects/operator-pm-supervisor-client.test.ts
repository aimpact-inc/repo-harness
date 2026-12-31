import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { decodePmInputReceipt, decodePmThreadView } from '../../src/core/board/pm-input-result';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';
import { createPmSupervisorClient } from '../../src/effects/operator/pm-supervisor-client';
import { pmChatWriteRoutes } from '../../src/effects/operator/pm-chat-route';
import { runOperatorWrite } from '../../src/effects/operator/write-run';

test('the queue-backed actual PM route binds exact request ID/payload, reads lost receipt without starting legacy host or re-sending', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-pm-client-'));
  const env = { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, 'rh') };
  const store = new MailboxStore(':memory:');
  try {
    const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
    const calls: Record<string, unknown>[] = [];
    const client = createPmSupervisorClient({
      env, cliArgv: [],
      async request(request) {
        calls.push({ ...request });
        if (request.registration_id !== 'repo_abc') return { ok: false, error: 'pm_project_unverified' };
        if (request.op === 'pm_input_accept') {
          store.acceptPmInput(scope, request.request_id as string, canonicalize({ text: request.text as string, quotes: request.quotes as string[] }), '2027-01-01T00:00:00Z');
          return { ok: false, error: 'mailbox_client_timeout' }; // actual store committed; transport lost the receipt
        }
        if (request.op === 'pm_input_status') return { ok: true, result: store.readPmInput(scope, request.request_id as string, request.expected_payload_sha256 as string | undefined) };
        if (request.op === 'pm_thread_view') return { ok: true, result: store.readPmThread(scope, request.before_seq as number | null) };
        return { ok: false, error: 'mail_request_invalid' };
      },
    });
    const routes = pmChatWriteRoutes({
      queue: client,
      host: () => { throw new Error('old host must not run'); },
      get store(): never { throw new Error('old direct board path must not run'); },
      enabled_runtimes: () => { throw new Error('legacy Claude gate must not run'); },
    });
    const route = routes.find(each => each.id === 'pm_chat_messages')!;
    const message = { text: 'owner request', quotes: [] };
    const operation = route.decode(message, ['repo_abc']);
    const id = randomUUID();
    const first = await runOperatorWrite(id, operation, env);
    expect(first.status).toBe(409);
    expect((await runOperatorWrite(id, route.decode({ text: 'different', quotes: [] }, ['repo_abc']), env)).status).toBe(409);
    expect(calls.map(x => x.op)).toEqual(['pm_input_accept']);
    const resolved = await runOperatorWrite(id, operation, env);
    expect(resolved).toMatchObject({ status: 202, body: { turn_id: id } });
    expect(await runOperatorWrite(id, operation, env)).toEqual(resolved);
    expect(calls.map(x => x.op)).toEqual(['pm_input_accept', 'pm_input_status']);
    expect(calls[1]!.expected_payload_sha256).toBe(sha256Prefixed(canonicalize(message)));
    const view = await client.thread('repo_abc', null);
    expect(view).toMatchObject({ repository_id: '101', pm_id: 'pm', thread_id: 'main', entries: [{ prompt: 'owner request', receipt: { request_id: id, state: 'queued' } }], first_unresolved: { request_id: id } });
    expect(await client.status('repo_abc', id, sha256Prefixed('different'))).toBeNull();
    const receipt = view.entries[0]!.receipt;
    expect(decodePmInputReceipt({ ...receipt, request_id: 'invalid' })).toBeNull();
    expect(decodePmInputReceipt({ ...receipt, state: 'completed' })).toBeNull();
    expect(decodePmThreadView({ ...view, entries: [{ ...view.entries[0]!, receipt: { ...receipt, repository_id: '202' } }] })).toBeNull();
    expect(JSON.stringify(view)).not.toContain('payload_sha256');
  } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
});
