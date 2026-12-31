import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { version } from '../../package.json';
import { PM_CHAT_TOOLS } from '../../src/core/operator/pm-chat';
import { sha256Hex } from '../../src/core/evidence/sha256';
import { pmChatTools, type PmChatToolContext } from '../../src/effects/operator/pm-chat-tools';
import { DocsReadError, type DocsFile, type DocsReader } from '../../src/effects/operator/docs-reader';
import { readPmGuide } from '../../src/effects/operator/pm-guide-reader';
import type { DocsRepositoryCache } from '../../src/effects/operator/docs-collector';
import { serveHostTools } from '../../src/effects/operator/host-tools';

const REF = 'refs/remotes/origin/main';
const STOP = () => { throw new Error('No action or network process belongs in this test'); };
function setup() {
  let repository: string | null = 'owner/repo';
  let docs: DocsRepositoryCache = { state: 'unavailable', reason: 'docs_pending' };
  const reads: unknown[] = [];
  const context: PmChatToolContext = {
    repository_id: 'one-project', github: () => repository, home: 'unused',
    env: {}, store: { read: STOP, change: STOP, latest: STOP }, docs: () => docs,
    run_process: STOP, seen: STOP, saw: STOP, source: () => 'typed', changed: STOP,
    turns: () => [], acted: STOP, settle: STOP,
    ports: { run_rh: STOP, agent_ended: STOP, send: STOP, stop: STOP },
  };
  const tools = pmChatTools(context);
  const ready = () => {
    const commit = 'a'.repeat(40);
    const text = 'Project document, not bundled guide.';
    const path = 'docs/example.md';
    const sha256 = sha256Hex(text);
    docs = {
      state: 'ready',
      tree: { protocol: 1, kind: 'operator_docs_tree', repository_id: 'one-project', ref: REF, commit, collected_at: '2026-12-31T00:00:00Z', files: [{ path, size: text.length, sha256 }] },
      reader: { async file(input: unknown): Promise<DocsFile> {
        reads.push(input);
        if (input !== path) throw new DocsReadError('path_denied');
        return { path, commit, committed_at: '2026-12-31T00:00:00Z', size: text.length, sha256, text, lines: [], worktree_differs: false };
      } } as DocsReader,
    };
  };
  return { tools, reads, ready, unbound: () => { repository = null; } };
}

async function connect(tools: ReturnType<typeof pmChatTools>) {
  const served = await serveHostTools('pm-guides-test', tools, 'Test the PM tool contract.');
  const client = new Client({ name: 'pm-guides-test', version: '1' });
  try { await client.connect(new StreamableHTTPClientTransport(new URL(served.server.url), { requestInit: { headers: served.server.headers } })); }
  catch (error) { await served.close(); throw error; }
  return {
    client,
    call: async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]!.text;
      return { error: result.isError === true, text };
    },
    close: async () => { try { await client.close(); } finally { await served.close(); } },
  };
}

test('PM discovers compact reference descriptions and reads the selected packaged guide through the same MCP tool names', async () => {
  const fixture = setup();
  const mcp = await connect(fixture.tools);
  try {
    expect((await mcp.client.listTools()).tools.map(tool => tool.name)).toEqual([...PM_CHAT_TOOLS]);
    const listed = await mcp.call('list_documents', { scope: 'guides' });
    expect(listed.error).toBe(false);
    const index = JSON.parse(listed.text);
    expect(index.version).toBe(version);
    expect(index.scope).toBe('guides');
    expect(index.boundary).toContain('does not grant tools');
    const ids: string[] = index.guides.map((guide: { id: string }) => guide.id);
    expect(ids).toContain('whiteboard');
    expect(ids).toContain('repo-harness-product:prd');
    expect(ids).toContain('repo-harness-feature-tree');
    expect(ids).toContain('repo-harness-architecture');
    expect(ids).toContain('repo-harness-issue-flow:acceptor');
    expect(ids).toContain('repo-harness-check');
    expect(ids).toContain('seat-tiers');
    expect(ids).toContain('herdr-machines');
    expect(ids.some(id => /autopilot|orchestrator|seat-handoff|setup|cloud-bridge|herdr-portal/.test(id))).toBe(false);
    expect(new Set(ids).size).toBe(ids.length);
    expect(index.guides.every((guide: object) => Object.keys(guide).sort().join(',') === 'description,id')).toBe(true);
    const reply = await mcp.call('read_document', { scope: 'guides', guide_id: 'repo-harness-product:prd' });
    expect(reply.error).toBe(false);
    const chosen = JSON.parse(reply.text);
    const bytes = readFileSync(new URL('../../assets/skills/repo-harness-product/references/prd.md', import.meta.url));
    expect(chosen.id).toBe('repo-harness-product:prd');
    expect(chosen.version).toBe(version);
    expect(chosen.source_sha256).toBe(sha256Hex(bytes));
    expect(chosen.content).toBe(bytes.toString('utf8'));
    expect(chosen.guides).toBeUndefined();
    const herdr = await mcp.call('read_document', { scope: 'guides', guide_id: 'herdr-machines' });
    expect(herdr.error).toBe(false);
    const machineGuide = JSON.parse(herdr.text);
    const machineBytes = readFileSync(new URL('../../assets/reference-configs/herdr-skill-context.md', import.meta.url));
    const machineMirror = readFileSync(new URL('../../docs/reference-configs/herdr-skill-context.md', import.meta.url));
    expect(machineGuide.id).toBe('herdr-machines');
    expect(machineGuide.source_sha256).toBe(sha256Hex(machineBytes));
    expect(machineGuide.content).toBe(machineBytes.toString('utf8'));
    expect(machineMirror.equals(machineBytes)).toBe(true);
    expect(machineGuide.content).toContain('does not authorize B to initiate work on A');
    expect(machineGuide.content).toContain('free_slots: null');
    expect(fixture.reads).toEqual([]);
    for (const id of ids) {
      const result = await mcp.call('read_document', { scope: 'guides', guide_id: id });
      expect(result.error, id).toBe(false);
      expect(JSON.parse(result.text).id).toBe(id);
    }
  } finally { await mcp.close(); }
});

test('guide selection refuses unknown IDs, path substitution and mixed project scope without touching the project document reader', async () => {
  const fixture = setup();
  fixture.ready();
  const mcp = await connect(fixture.tools);
  try {
    for (const [args, code] of [
      [{ scope: 'guides', guide_id: 'unknown-guide' }, 'unknown_guide'],
      [{ scope: 'guides', guide_id: 'docs/example.md' }, 'unknown_guide'],
      [{ scope: 'guides', guide_id: '../whiteboard' }, 'unknown_guide'],
      [{ scope: 'guides', guide_id: 'repo-harness-orchestrator' }, 'unknown_guide'],
      [{ scope: 'guides', guide_id: 'whiteboard', path: 'docs/example.md' }, 'invalid_input'],
      [{ path: 'docs/example.md', guide_id: 'whiteboard' }, 'invalid_input'],
      [{ scope: 'guides', path: 'docs/example.md' }, 'invalid_input'],
      [{ scope: 'elsewhere', path: 'docs/example.md' }, 'invalid_input'],
    ] as const) {
      const result = await mcp.call('read_document', args);
      expect(result.error, JSON.stringify(args)).toBe(true);
      expect(JSON.parse(result.text).refused).toBe(code);
    }
    expect(fixture.reads).toEqual([]);
    expect(JSON.parse((await mcp.call('list_documents', {})).text)).toEqual({ ref: REF, files: ['docs/example.md'] });
    expect((await mcp.call('read_document', { path: 'docs/example.md' })).text).toBe('Project document, not bundled guide.');
    expect((await mcp.call('read_document', { scope: 'project', path: 'docs/example.md' })).text).toBe('Project document, not bundled guide.');
    const denied = await mcp.call('read_document', { path: 'whiteboard' });
    expect(denied.error).toBe(true);
    expect(JSON.parse(denied.text).refused).toBe('path_denied');
    expect(fixture.reads).toEqual(['docs/example.md', 'docs/example.md', 'whiteboard']);
    fixture.unbound();
    expect(JSON.parse((await mcp.call('list_documents', { scope: 'guides' })).text).refused).toBe('github_unknown');
    expect(JSON.parse((await mcp.call('read_document', { scope: 'guides', guide_id: 'whiteboard' })).text).refused).toBe('github_unknown');
  } finally { await mcp.close(); }
});

test('an absent, invalid or oversized bundled guide is unavailable and an unknown ID does not read any bytes', () => {
  const read = (path: string): Buffer => {
    expect(path).toBe('assets/reference-configs/whiteboard.md');
    throw new Error('fixture has no bundled file');
  };
  expect(readPmGuide('whiteboard', read)).toEqual({ ok: false, code: 'guide_unavailable' });
  expect(readPmGuide('whiteboard', () => Buffer.from([0xff]))).toEqual({ ok: false, code: 'guide_unavailable' });
  expect(readPmGuide('whiteboard', () => Buffer.alloc(24_001))).toEqual({ ok: false, code: 'guide_unavailable' });
  expect(readPmGuide('whiteboard', () => Buffer.from('\n'.repeat(20_000)))).toEqual({ ok: false, code: 'guide_unavailable' });
  expect(readPmGuide('unlisted', STOP)).toEqual({ ok: false, code: 'unknown_guide' });
});
