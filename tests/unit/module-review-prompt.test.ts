import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ArchctxClientError, decodeDocsAnchorsReport, decodeProjectionCheckFreshness } from '../../src/core/architecture/projection';
import { ArchitectureModelReader } from '../../src/effects/architecture/model-reader';
import { generatedSummaryState, moduleGraph, type ModelNode } from '../../src/core/architecture/module-view';
import { decodeArchitectureModuleDetail } from '../../src/core/operator/architecture';
import { projectionResultReceiptDigest } from 'archctx-contracts';
import { sha256Hex } from '../../src/core/evidence/sha256';
import type { JsonValue } from '../../src/core/evidence/types';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { redactMcpText } from '../../src/cli/mcp/redaction';
import { reviewPacket } from '../../src/core/board/acceptance-gate/review';
import { extractIssueReviewSections, renderReviewInputDocument, reviewInputRelativePath } from '../../src/core/board/acceptance-gate/review-input';
import { redactReviewInputText } from '../../src/core/board/redaction';
import { containsSecret, replaceSecrets } from '../../src/core/security/secret-patterns';
import { applyRedactionSpans } from '../../src/core/security/secret-text-utils';
import { MODULE_DOC, MODULE_FLOW, MODULE_ID, MODULE_NODE, fixtureCommit, fixtureGit, fixtureWrite, fixtureYaml, moduleRepository, projectionCheckResult } from '../helpers/module-repository';
import { assertLinearRedactionScaling } from '../helpers/redaction-scaling';

// Fits the instructions and shard header while the fixtures still need several shards.
const SHARD_BUDGET_BYTES = 2_560;
const roots: string[] = [];
function repo(options: Parameters<typeof moduleRepository>[0] = {}): string { const root = moduleRepository(options); roots.push(root); return root; }
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

describe('committed module review prompt', () => {
  test('reads schema-valid facts, real flow evidence, section 3 and document metadata deterministically', () => {
    const root = repo();
    const first = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    const second = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(second).toEqual(first);
    expect(first.schema_version).toBe('repo-harness.module-review-prompt.v1');
    expect(first.prompt).toContain('sourceSymbol'); expect(first.prompt).toContain('Keep one model authority.');
    expect(first.prompt).not.toContain('Private plan body'); expect(first.prompt).not.toContain('Not part of section 3.');
    expect(first.prompt).not.toContain(root); expect(first.worktree_dirty_paths).toEqual([]); expect(first.dirty_content_sha256).toBeNull();
    expect(new ArchitectureModelReader(root).list().modules[0].state).toEqual({ model_valid: 'valid', generated_summary: 'unknown', section3: 'present' });
    const { shard, prompt, digest, ...metadata } = first;
    // JSON round trip gives the canonicalizer its JSON-value input contract.
    expect(digest).toBe(sha256Hex(canonicalize(JSON.parse(JSON.stringify(metadata)) as JsonValue)));
    expect(shard.bytes).toBe(Buffer.byteLength(prompt));
  });
  test.each([
    ['AC_MODEL_ADOPTION_REQUIRED', 'model_missing'], ['AC_SCHEMA_INVALID', 'model_invalid'],
    ['AC_PATH_DENIED', 'path_escape'], ['AC_PRECONDITION_FAILED', 'git_read_failed'],
    ['AC_REPO_NOT_FOUND', 'git_read_failed'], ['RH_ARCHCTX_TIMEOUT', 'timeout'], ['AC_RUNTIME_UNAVAILABLE', 'unavailable'],
  ])('maps export failure %s to %s', (code, expected) => {
    const root = repo();
    expect(() => new ArchitectureModelReader(root, { run: () => {
      throw new ArchctxClientError({ code, action: 'check-and-retry-same-request', message: 'Injected transport failure.' });
    } }).list()).toThrow(expected);
  });
  test('preserves a file path reported by the native export', () => {
    const root = repo();
    fixtureWrite(root, MODULE_FLOW, 'id: [broken'); fixtureCommit(root);
    expect(() => new ArchitectureModelReader(root).list()).toThrow(`model_invalid: ${MODULE_FLOW}`);
  });
  test('maps an untyped transport error to unavailable', () => {
    expect(() => new ArchitectureModelReader(repo(), { run: () => { throw new Error('output exceeded maxBuffer'); } })).toThrow('unavailable');
  });
  test('binds source hashes and sizes to the committed export inputs', () => {
    const root = repo(), reader = new ArchitectureModelReader(root), packet = reader.reviewPrompt(MODULE_ID);
    const model = packet.sources.filter(source => source.path.startsWith('.archcontext/model/'));
    for (const source of packet.sources.filter(source => source.path.startsWith('.archcontext/') || source.path === MODULE_DOC)) {
      const bytes = readFileSync(join(root, source.path));
      expect(source).toMatchObject({ bytes: bytes.length, sha256: sha256Hex(bytes) });
    }
    expect(packet.model_sha256).toBe(sha256Hex(canonicalize(model.map(({ path, sha256 }) => ({ path, sha256 })))));
    expect(packet.doc_sha256).toBe(sha256Hex(readFileSync(join(root, MODULE_DOC))));
    expect(reader.detail(MODULE_ID).state.model_valid).toBe('valid');
  });
  test('fails on a missing capability; missing module doc and empty section 3 are pending', () => {
    const root = repo({ section3: '' });
    expect(() => new ArchitectureModelReader(root).reviewPrompt('capability.test.missing')).toThrow('capability_not_found');
    expect(new ArchitectureModelReader(root).reviewPrompt(MODULE_ID).prompt).toContain('§3 pending');
    fixtureGit(root, ['rm', MODULE_DOC]); fixtureCommit(root);
    const prompt = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(prompt.doc_sha256).toBeNull(); expect(prompt.prompt).toContain('§3 pending');
  });
  test('keeps dirty bytes out of prompt content and changes digest on same-path edits', () => {
    const root = repo(), clean = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    fixtureWrite(root, MODULE_DOC, 'Dirty human content.\n'); fixtureWrite(root, 'src/module/new.ts', 'first');
    const dirty = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(dirty.worktree_dirty_paths).toEqual([MODULE_DOC, 'src/module/new.ts']);
    expect(dirty.prompt).toContain('Keep one model authority.'); expect(dirty.prompt).not.toContain('Dirty human content.');
    expect(dirty.digest).not.toBe(clean.digest); expect(dirty.dirty_content_sha256).not.toBeNull();
    fixtureWrite(root, 'src/module/new.ts', 'second');
    const next = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(next.worktree_dirty_paths).toEqual(dirty.worktree_dirty_paths); expect(next.digest).not.toBe(dirty.digest);
  });
  test('binds staged blob identity separately from the same worktree bytes', () => {
    const root = repo(), path = 'src/module/read.ts';
    const reader = new ArchitectureModelReader(root), commit = reader.commit;
    const observe = (staged: string) => {
      fixtureWrite(root, path, staged); fixtureGit(root, ['add', '--', path]);
      const index = fixtureGit(root, ['rev-parse', `:${path}`]);
      fixtureWrite(root, path, 'fixed worktree bytes');
      expect(fixtureGit(root, ['status', '--porcelain=v1', '--', path])).toBe(`MM ${path}`);
      return { index, packet: reader.reviewPrompt(MODULE_ID) };
    };
    const first = observe('staged first'), second = observe('staged second');
    expect(first.index).not.toBe(second.index);
    expect(second.packet.commit).toBe(commit);
    expect(second.packet.worktree_dirty_paths).toEqual(first.packet.worktree_dirty_paths);
    expect(second.packet.dirty_content_sha256).not.toBe(first.packet.dirty_content_sha256);
    expect(second.packet.digest).not.toBe(first.packet.digest);
    expect(second.packet.model_sha256).toBe(first.packet.model_sha256);
    expect(second.packet.doc_sha256).toBe(first.packet.doc_sha256);
    for (const packet of [first.packet, second.packet]) {
      expect(packet.prompt).not.toContain('staged first'); expect(packet.prompt).not.toContain('staged second');
      expect(packet.prompt).not.toContain('fixed worktree bytes');
    }
    expect(reader.reviewPrompt(MODULE_ID)).toEqual(second.packet);
  });
  test('binds staged modes and keeps unmerged stage objects distinct', () => {
    const root = repo(), path = 'src/module/read.ts', reader = new ArchitectureModelReader(root);
    fixtureWrite(root, path, 'fixed worktree bytes');
    fixtureGit(root, ['update-index', '--chmod=+x', '--', path]);
    const executable = reader.reviewPrompt(MODULE_ID);
    fixtureGit(root, ['update-index', '--chmod=-x', '--', path]);
    const regular = reader.reviewPrompt(MODULE_ID);
    expect(executable.worktree_dirty_paths).toEqual(regular.worktree_dirty_paths);
    expect(executable.dirty_content_sha256).not.toBe(regular.dirty_content_sha256);
    expect(executable.digest).not.toBe(regular.digest);
    const base = fixtureGit(root, ['rev-parse', `HEAD:${path}`]);
    fixtureWrite(root, path, 'staged side one');
    const first = fixtureGit(root, ['hash-object', '-w', '--', path]);
    fixtureWrite(root, path, 'staged side two');
    const second = fixtureGit(root, ['hash-object', '-w', '--', path]);
    fixtureWrite(root, path, 'fixed worktree bytes');
    const observeConflict = (theirs: string) => {
      const result = Bun.spawnSync(['git', 'update-index', '--index-info'], {
        cwd: root, stdin: Buffer.from(`0 ${'0'.repeat(40)}\t${path}\n100644 ${base} 1\t${path}\n100644 ${first} 2\t${path}\n100644 ${theirs} 3\t${path}\n`),
      });
      expect(result.exitCode).toBe(0);
      expect(fixtureGit(root, ['ls-files', '--unmerged', '--', path]).split('\n')).toHaveLength(3);
      return reader.reviewPrompt(MODULE_ID);
    };
    const conflict = observeConflict(second), changed = observeConflict(base);
    expect(changed.worktree_dirty_paths).toEqual(conflict.worktree_dirty_paths);
    expect(changed.dirty_content_sha256).not.toBe(conflict.dirty_content_sha256);
    expect(changed.digest).not.toBe(conflict.digest);
    expect(changed.prompt).not.toContain('fixed worktree bytes');
    expect(changed.prompt).not.toContain('staged side');
  });
  test('reads real staged renames with arrow text and quoted UTF-8 names', () => {
    for (const target of ['src/module/name -> arrow.ts', 'src/module/新 "文件" -> arrow.ts']) {
      const root = repo(), source = 'src/module/read.ts';
      fixtureGit(root, ['mv', '--', source, target]);
      const packet = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
      expect(packet.worktree_dirty_paths).toEqual([source, target].sort());
      expect(packet.dirty_content_sha256).not.toBeNull();
      expect(new ArchitectureModelReader(root).reviewPrompt(MODULE_ID)).toEqual(packet);
    }
  });
  test('oversize UTF-8 content is complete across bounded shards with one digest and instructions only at the end', () => {
    const root = repo({ section3: '决策🙂'.repeat(5000), budget: SHARD_BUDGET_BYTES }), reader = new ArchitectureModelReader(root);
    const first = reader.reviewPrompt(MODULE_ID), packets = Array.from({ length: first.shard.count }, (_, index) => reader.reviewPrompt(MODULE_ID, { shard: index + 1 }));
    expect(first.budget.incomplete).toBe(true); expect(first.budget.omitted_sections).toContain('section3');
    expect(packets.length).toBeGreaterThan(1);
    let full = '';
    for (const packet of packets) {
      expect(packet.digest).toBe(first.digest); expect(packet.budget).toEqual(first.budget);
      expect(packet.shard.bytes).toBeLessThanOrEqual(SHARD_BUDGET_BYTES);
      expect(packet.prompt).toContain(`shard ${packet.shard.index}/${packets.length}`);
      const body = packet.prompt.slice(packet.prompt.indexOf('\n\n') + 2); full += body;
      if (packet.shard.index !== packets.length) expect(body).not.toContain('REVIEW INSTRUCTIONS');
    }
    expect(sha256Hex(full)).toBe(first.full_prompt_sha256); expect(full).toContain('决策🙂'.repeat(5000));
    expect(first.budget.used_bytes).toBe(packets.reduce((bytes, packet) => bytes + packet.shard.bytes, 0));
    expect(() => reader.reviewPrompt(MODULE_ID, { shard: packets.length + 1 })).toThrow('shard_out_of_range');
  });
  test('every multi-shard boundary lists deferred sections, including instructions', () => {
    const root = repo({ section3: 'x'.repeat(560), budget: SHARD_BUDGET_BYTES });
    const reader = new ArchitectureModelReader(root), first = reader.reviewPrompt(MODULE_ID);
    expect(first.shard.count).toBeGreaterThan(1);
    expect(first.budget.omitted_sections.length).toBeGreaterThan(0);
    expect(first.budget.omitted_sections).toContain('review_instructions');
    const last = reader.reviewPrompt(MODULE_ID, { shard: first.shard.count });
    expect(last.prompt).toContain('REVIEW INSTRUCTIONS'); expect(last.shard.bytes).toBeLessThanOrEqual(SHARD_BUDGET_BYTES);
  });
  test('handles quoted UTF-8 dirty paths as content observations', () => {
    const root = repo(); fixtureWrite(root, 'src/module/新 文件.ts', 'new source');
    const prompt = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(prompt.worktree_dirty_paths).toEqual(['src/module/新 文件.ts']); expect(prompt.dirty_content_sha256).not.toBeNull();
  });
  test('rejects traversal, absolute includes and committed or worktree symlinks', () => {
    for (const include of ['../outside/**', '/tmp/outside/**']) expect(() => new ArchitectureModelReader(repo({ include }))).toThrow();
    const root = repo(); rmSync(join(root, 'src/module/read.ts')); symlinkSync('/tmp', join(root, 'src/module/read.ts'));
    expect(() => new ArchitectureModelReader(root)).toThrow('path_escape'); fixtureCommit(root);
    expect(() => new ArchitectureModelReader(root)).toThrow('path_escape');
  });
  test('rejects secrets in committed section 3 and diff but accepts tokens: null', () => {
    for (const section3 of ['sk-'+ 'A'.repeat(25), 'https://hooks.slack.com/services/TTEST/BTEST/fake-secret', 'https://user:pass@example.invalid/db']) {
      expect(() => new ArchitectureModelReader(repo({ section3 })).reviewPrompt(MODULE_ID)).toThrow('secret_detected');
    }
    const root = repo({ section3: 'tokens: null\nTOKEN: null\nSECRET: none\nPASSWORD: ""' });
    const reader = new ArchitectureModelReader(root), base = reader.commit;
    expect(reader.reviewPrompt(MODULE_ID).prompt).toContain('tokens: null');
    fixtureWrite(root, 'src/module/read.ts', '// ghp_'+'A'.repeat(25)); const head = fixtureCommit(root);
    expect(() => new ArchitectureModelReader(root).reviewPrompt(MODULE_ID, { base, head })).toThrow('secret_detected');
  });
  test('requires both diff refs and rejects option injection without creating an output file', () => {
    const root = repo(), reader = new ArchitectureModelReader(root);
    expect(() => reader.reviewPrompt(MODULE_ID, { base: 'HEAD' })).toThrow('diff_refs_required');
    expect(() => reader.reviewPrompt(MODULE_ID, { head: 'HEAD' })).toThrow('diff_refs_required');
    expect(() => reader.reviewPrompt(MODULE_ID, { base: 'HEAD', head: '--output=/tmp/rh-must-not-write' })).toThrow('revision_invalid');
    const packet = reader.reviewPrompt(MODULE_ID, { base: 'HEAD', head: 'HEAD' });
    expect(packet.mode).toBe('diff'); expect(packet.base).toBe(reader.commit); expect(packet.head).toBe(reader.commit);
  });
  test('rejects the whole model when one flow is invalid', () => {
    const root = repo();
    const flow = Bun.YAML.parse(readFileSync(join(root, MODULE_FLOW), 'utf8')) as { id: string };
    flow.id = 'flow.Module.primary'; fixtureWrite(root, MODULE_FLOW, fixtureYaml(flow)); fixtureCommit(root);
    expect(() => new ArchitectureModelReader(root).list()).toThrow('model_invalid');
    expect(() => new ArchitectureModelReader(root).reviewPrompt(MODULE_ID)).toThrow('model_invalid');
  });
  test('accepts first-segment hyphens from the published 0.6.2 flow schema', () => {
    const capabilityId = 'capability.test-suite.module';
    const flowId = 'flow.module-name.primary';
    const root = repo({ capabilityId, flowId }), reader = new ArchitectureModelReader(root);
    expect(reader.list().modules[0].state.model_valid).toBe('valid');
    expect(reader.detail(capabilityId).flows[0].id).toBe(flowId);
    const prompt = reader.reviewPrompt(capabilityId);
    expect(prompt.capability_id).toBe(capabilityId);
    expect(prompt.prompt).toContain(flowId);
    expect(new ArchitectureModelReader(root).reviewPrompt(capabilityId).digest).toBe(prompt.digest);
  });
  test('reads the schema-valid not-applicable flow branch and its reason', () => {
    const root = repo();
    fixtureWrite(root, MODULE_FLOW, fixtureYaml({ schemaVersion: 'archcontext.flow/v1', id: 'flow.module.primary',
      capabilityId: MODULE_ID, name: 'Optional flow', applicability: 'not-applicable', rationale: 'This module has no runtime flow.' }));
    fixtureCommit(root);
    const reader = new ArchitectureModelReader(root);
    expect(reader.list().modules[0].state.model_valid).toBe('valid');
    expect(reader.detail(MODULE_ID).flows).toEqual([{ id: 'flow.module.primary', capabilityId: MODULE_ID, name: 'Optional flow',
      applicability: 'not-applicable', rationale: 'This module has no runtime flow.' }]);
    expect(reader.reviewPrompt(MODULE_ID).prompt).toContain('This module has no runtime flow.');
  });
  test('refreshes HEAD and manifest budget in each new reader', () => {
    const root = repo(), before = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    fixtureWrite(root, MODULE_DOC, '## 3. Decisions\nNew committed decision.\n');
    fixtureWrite(root, '.archcontext/manifest.yaml', fixtureYaml({ ...JSON.parse(readFileSync(join(root, '.archcontext/manifest.yaml'), 'utf8')), runtime: { contextBudgetBytes: 3000 } })); fixtureCommit(root);
    const after = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(after.commit).not.toBe(before.commit); expect(after.budget.input_cap_bytes).toBe(3000); expect(after.prompt).toContain('New committed decision.');
  });
});

test('graph containment has no inferred calls and folds each side after eight neighbors', () => {
  const nodes: ModelNode[] = [{ id: MODULE_ID, name: 'Module', kind: 'capability', status: 'active', summary: '' },
    { id: 'component.child', parent: MODULE_ID, name: 'Child', kind: 'component', status: 'active', summary: '' },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `capability.test.caller${i}`, name: `Caller ${i}`, kind: 'capability' as const, status: 'active', summary: '' }))];
  const graph = moduleGraph(MODULE_ID, nodes, nodes.slice(2).map((node, i) => ({ id: `relation.${i}`, source: node.id, target: MODULE_ID, kind: i ? 'calls' : 'depends-on', intent: 'Call' })));
  expect(graph.nodes.filter(node => node.role === 'caller' && node.kind !== 'group')).toHaveLength(8);
  expect(graph.nodes.find(node => node.kind === 'group')).toMatchObject({ count: 2, id: `group.caller.${MODULE_ID}` });
  expect(graph.edges.some(edge => edge.source === 'component.child' || edge.target === 'component.child')).toBe(false);
  // ArchContext reads every relation from source to target, `depends-on` included.
  expect(graph.edges.every(edge => edge.direction === 'directed')).toBe(true);
  const ids = new Set(graph.nodes.map(node => node.id)); expect(graph.edges.every(edge => ids.has(edge.source) && ids.has(edge.target))).toBe(true);
});

test('narrowed secret rules preserve absent values', () => {
  expect(containsSecret('tokens: null\nTOKEN: none\nAPI_KEY: ""')).toBe(false);
  expect(containsSecret('PASSWORD=""\nPASSWORD="" # comment\nPASSWORD="" ;\nPASSWORD = ``\n{"password": ""}')).toBe(false);
  expect(containsSecret('API_KEY=sample-secret')).toBe(true);
  expect(containsSecret('APIKEY=sample-secret')).toBe(true);
  expect(containsSecret('DATABASEURL=sample-db-url')).toBe(true);
  expect(containsSecret('const PASSWORD = "" + "correct horse battery staple";')).toBe(true);
  expect(containsSecret('const PASSWORD\n  = "correct horse battery staple";')).toBe(true);
  expect(containsSecret("PASSWORD='parents\\' house password'")).toBe(true);
  expect(containsSecret("PASSWORD='',battery-staple")).toBe(true);
  expect(containsSecret("PASSWORD='a']b")).toBe(true);
  expect(containsSecret("PASSWORD='a')b")).toBe(true);
  expect(containsSecret("PASSWORD='a'}b")).toBe(true);
  expect(containsSecret('PASSWORD = "%s" % "correct horse battery staple"')).toBe(true);
  expect(containsSecret('PASSWORD = "{0}" -f "correct horse battery staple"')).toBe(true);
  expect(containsSecret('PASSWORD = "" or "correct horse battery staple"')).toBe(true);
  expect(containsSecret('PASSWORD = "{}".format("correct horse battery staple")')).toBe(true);
  expect(containsSecret('PASSWORD = `my #secret pass`')).toBe(true);
  expect(containsSecret('const PASSWORD = "" /* note */ + "secret";')).toBe(true);
  expect(containsSecret("PASSWORD = '' ?? \"secret\"")).toBe(true);
  expect(containsSecret('PASSWORD = "" || "secret"')).toBe(true);
  expect(containsSecret('PASSWORD = "" && "secret"')).toBe(true);
  expect(containsSecret('PASSWORD = "" . "secret"')).toBe(true);
  expect(containsSecret('PASSWORD = "" "secret"')).toBe(true);
  expect(containsSecret('123456789:'+'a'.repeat(35))).toBe(true);
  expect(containsSecret('SSH_PASSPHRASE=cedar!cloud7')).toBe(true);
  expect(containsSecret('//registry.npmjs.org/:_auth=YWxpY2U6c2FtcGxlMTIz')).toBe(true);
  expect(containsSecret('//registry.npmjs.org/:_auth="YWxpY2U6c2FtcGxlMTIz"')).toBe(true);
  expect(containsSecret('//registry.npmjs.org/:_auth=""')).toBe(false);
  expect(containsSecret('curl --user alice:test-only7 https://svc.example/')).toBe(true);
  expect(containsSecret('curl -ualice:test-only7 https://svc.example/')).toBe(true);
  expect(containsSecret('curl --url https://svc.example/ && git diff -u file.ts')).toBe(false);
  expect(containsSecret('https://svc.example/?access_key=fake%21access7')).toBe(true);
  expect(containsSecret('https://svc.example/?accessKey=fake%21access7')).toBe(true);
  for (const { label, fullCount, build } of [
    { label: 'PASSWORD+newlines+spaces', fullCount: 65536, build: (n: number) => 'PASSWORD' + '\n'.repeat(n) + ' '.repeat(n) },
    { label: 'empty-quoted-10k', fullCount: 10000, build: (n: number) => 'PASSWORD="";'.repeat(n) },
    { label: 'empty-quoted-20k', fullCount: 20000, build: (n: number) => 'PASSWORD="";'.repeat(n) },
    { label: 'double-slashes', fullCount: 32768, build: (n: number) => '//'.repeat(n) },
    { label: 'curl-flags', fullCount: 20000, build: (n: number) => 'curl ' + '-s '.repeat(n) },
  ]) {
    const smallInput = build(Math.floor(fullCount / 4));
    const stressInput = build(fullCount);
    expect(containsSecret(stressInput)).toBe(false);
    assertLinearRedactionScaling(
      `${label} [containsSecret]`,
      () => { containsSecret(smallInput); },
      () => { containsSecret(stressInput); },
    );
  }
});

test('OpenAI prompt detection uses a token boundary without shrinking MCP redaction', () => {
  expect(containsSecret('bound-task-abcdefghijklmnopqrstuv')).toBe(false);
  expect(containsSecret('"sk-'+'A'.repeat(24)+'"')).toBe(true);
  expect(containsSecret('TOKEN=prefixsk-'+'A'.repeat(24))).toBe(true);
});

test('each formerly quadratic secret rule stays linear from a 64 KiB to a 256 KiB run and still matches on a 1 MiB run', () => {
  const makeRows = (size: number) => {
  const run = (unit: string) => unit.repeat(Math.ceil(size / unit.length));
  const keyBegin = '-----BEGIN PRIVATE KEY-----', keyEnd = '-----END PRIVATE KEY-----', key = keyBegin + '\nbody\n' + keyEnd;
  const mcp = (text: string) => redactMcpText(text).text;
  const rows: ReadonlyArray<{ run: string; sample: string; replacement?: string; redact?: (text: string) => string }> = [
    { run: run('a'), sample: '://user:pass@example.invalid', replacement: '[CREDENTIAL URL REDACTED]' },
    { run: run('//'), sample: 'registry.npmjs.org/:_auth=fake', replacement: '[NPMRC AUTH REDACTED]' },
    { run: run('http://'), sample: '?token=fake', replacement: '[ENDPOINT REDACTED]' },
    { run: run('eyJ'), sample: '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12), replacement: '[JWT REDACTED]' },
    { run: run(keyBegin + '\n'), sample: keyEnd, replacement: '[PRIVATE KEY REDACTED]' },
    // The match start is 1 MiB after the text start, so the rule walks back the whole run.
    { run: run('a'), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    // Each run below holds text that passes for the start of a rule, but no complete start literal.
    { run: run('-'), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    { run: run('-'.repeat(80) + '\n' + 'x'.repeat(75) + '\n'), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    { run: run('| --- | ----- | ----- |\n'), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    { run: run('-----BEGIN PRIVATE KEY\n'), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    { run: run(keyEnd + '\n'), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    // Each run below walks a label: one word over the whole run, or a header over the word limit.
    { run: '-----BEGIN ' + run('A'), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    { run: run('-----BEGIN A B C D E F G H I '), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    { run: '-----BEGIN ' + run('A-'), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    { run: run('-----BEGIN A-B-C-D-E-F-G-H-I '), sample: key, replacement: '[PRIVATE KEY REDACTED]' },
    ...['- ', ' -', '---- ', ' ----'].map(unit => ({ run: run(unit), sample: key, replacement: '[PRIVATE KEY REDACTED]' })),
    ...[['PGP PRIVATE KEY BLOCK'], ['EC PRIVATE KEY'], ['DSA PRIVATE KEY'], ['ENCRYPTED PRIVATE KEY'], ['RSA-PSS PRIVATE KEY'], ['PGP SECRET KEY BLOCK'], ['SSH2 ENCRYPTED PRIVATE KEY', '---- ', ' ----']].flatMap(([label, open = '-----', close = '-----']) => {
      const begin = `${open}BEGIN ${label}${close}`, end = `${open}END ${label}${close}`, block = begin + '\nbody\n' + end;
      return [[begin + '\n', end], ['a', block], ['-', block]].map(([unit, sample]) => ({ run: run(unit), sample, replacement: '[PRIVATE KEY REDACTED]' }));
    }),
    // Each run below has one start every 100 characters, so each walk crosses a long gap.
    { run: run('1'.repeat(99) + 'a'), sample: '://user:pass@example.invalid', replacement: '[CREDENTIAL URL REDACTED]' },
    { run: run('http://' + 'a'.repeat(93)), sample: '?token=fake', replacement: '[ENDPOINT REDACTED]' },
    { run: run('eyJ' + 'a'.repeat(97)), sample: '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12), replacement: '[JWT REDACTED]' },
    { run: run('TOKEN'), sample: '=fake' },
    { run: 'TOKEN=null' + ' '.repeat(size), sample: 'x' },
    { run: run('TOKEN'), sample: '=fake', replacement: '=[REDACTED]', redact: mcp },
  ];
  return rows;
  };
  const exercise = (row: ReturnType<typeof makeRows>[number]) => {
    const text = row.run + row.sample, redact = row.redact ?? replaceSecrets;
    return { bare: containsSecret(row.run), unchanged: redact(row.run) === row.run, matched: containsSecret(text), replaced: redact(text) };
  };
  // A linear rule takes 4 times as long on 4 times the text; a quadratic rule takes 16 times. Load on the runner scales both sizes alike.
  // The pair stays far below 384 KiB: past a size that depends on the row (384 to 1024 KiB) the regex engine changes mode and the time steps up about 8 times, with no change in order.
  const small = makeRows(64 * 1024), medium = makeRows(256 * 1024);
  makeRows(1024 * 1024).forEach((row, index) => {
    const smallRow = small[index]!, mediumRow = medium[index]!;
    const redact = row.redact ?? replaceSecrets;
    const smallText = smallRow.run + smallRow.sample, mediumText = mediumRow.run + mediumRow.sample;
    assertLinearRedactionScaling(`row-${index} [containsSecret/bare]`, () => { containsSecret(smallRow.run); }, () => { containsSecret(mediumRow.run); });
    assertLinearRedactionScaling(`row-${index} [redact/bare]`, () => { redact(smallRow.run); }, () => { redact(mediumRow.run); });
    assertLinearRedactionScaling(`row-${index} [containsSecret/matched]`, () => { containsSecret(smallText); }, () => { containsSecret(mediumText); });
    assertLinearRedactionScaling(`row-${index} [redact/matched]`, () => { redact(smallText); }, () => { redact(mediumText); });
    const result = exercise(row);
    expect(result.bare).toBe(false);
    expect(result.unchanged).toBe(true);
    expect(result.matched).toBe(true);
    if (row.replacement) expect(result.replaced.includes(row.replacement)).toBe(true);
  });
});

test('the private key rule withholds each block label, and an END of any label closes a BEGIN', () => {
  const block = (begin: string, end: string) => `x -----BEGIN ${begin}-----\nbody\n-----END ${end}----- y`;
  const ssh = (begin: string, end: string) => `x ---- BEGIN ${begin} ----\nComment: "synthetic"\nbody\n---- END ${end} ----\ny`;
  for (const label of ['PRIVATE KEY', 'RSA PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'PGP PRIVATE KEY BLOCK', 'EC PRIVATE KEY', 'DSA PRIVATE KEY', 'ENCRYPTED PRIVATE KEY', 'TSS2 PRIVATE KEY', 'NEBULA ED25519 PRIVATE KEY', 'PGP PRIVATE KEY', 'RSA-PSS PRIVATE KEY', 'ML-DSA-65 PRIVATE KEY', 'PGP SECRET KEY BLOCK']) {
    expect(replaceSecrets(block(label, label))).toBe('x [PRIVATE KEY REDACTED] y');
  }
  expect(replaceSecrets(ssh('SSH2 ENCRYPTED PRIVATE KEY', 'SSH2 ENCRYPTED PRIVATE KEY'))).toBe('x [PRIVATE KEY REDACTED]\ny');
  expect(replaceSecrets(block('PGP PRIVATE KEY BLOCK', 'RSA PRIVATE KEY'))).toBe('x [PRIVATE KEY REDACTED] y');
  for (const label of ['PUBLIC KEY', 'CERTIFICATE', 'PGP PUBLIC KEY BLOCK', 'PGP SECRET KEY', '-RSA PRIVATE KEY', 'RSA- PRIVATE KEY', 'RSA--PSS PRIVATE KEY', 'A-B-C-D-E-F-G-H-I PRIVATE KEY']) expect(replaceSecrets(block(label, label))).toBe(block(label, label));
  expect(replaceSecrets(ssh('SSH2 PUBLIC KEY', 'SSH2 PUBLIC KEY'))).toBe(ssh('SSH2 PUBLIC KEY', 'SSH2 PUBLIC KEY'));
});

test('applyRedactionSpans splices ordered, out-of-order, adjacent, and overlapping spans deterministically', () => {
  expect(applyRedactionSpans('abcdef', [])).toBe('abcdef');
  expect(applyRedactionSpans('abcdef', [{ start: 1, end: 3 }, { start: 3, end: 5 }])).toBe('a[REDACTED][REDACTED]f');
  expect(applyRedactionSpans('abcdef', [{ start: 3, end: 5 }, { start: 1, end: 3 }])).toBe('a[REDACTED][REDACTED]f');
  expect(applyRedactionSpans('abcdef', [{ start: 2, end: 5 }, { start: 1, end: 4 }])).toBe('a[REDACTED]f');
  expect(applyRedactionSpans('abcdef', [{ start: -2, end: 2 }, { start: 4, end: 99, replacement: '[X]' }])).toBe('[REDACTED]cd[X]');
});

function moduleNode(root: string): Record<string, unknown> & { source: Record<string, unknown> } {
  return JSON.parse(readFileSync(join(root, MODULE_NODE), 'utf8'));
}
const anchorsReport = (findingPath = 'src/module/read.ts') => ({
  schemaVersion: 'archcontext.docs-anchors/v2', profile: 'repo-harness/v1', codeFacts: { availability: 'unavailable', reasonCode: 'index-missing' },
  summary: { nodes: 2, documents: 1, citations: 3, findings: 2, unchecked: 0, byKind: { 'line-moved': 0, 'line-out-of-range': 1, 'missing-path': 1, 'missing-symbol': 0, 'unknown-selector': 0 } },
  nodes: [
    { nodeId: 'capability.other.module', citationCount: 1, findings: [{ kind: 'missing-path', origin: { kind: 'node-summary' }, citation: { text: 'gone/other.ts', path: 'gone/other.ts' } }], unchecked: [] },
    { nodeId: MODULE_ID, documentPath: MODULE_DOC, citationCount: 2,
      findings: [{ kind: 'line-out-of-range', origin: { kind: 'document', path: MODULE_DOC, line: 5 }, citation: { text: `${findingPath}:99`, path: findingPath, line: 99 }, lineCount: 1 }], unchecked: [] },
  ],
});

describe('issue 677 architecture readers', () => {
  test('generated_summary comes from a projection check for HEAD and stays unknown without one', () => {
    const root = repo(), reader = new ArchitectureModelReader(root);
    expect(reader.list().modules[0].state.generated_summary).toBe('unknown');
    const stale = decodeProjectionCheckFreshness(projectionCheckResult(reader.commit, [MODULE_DOC]));
    const fresh = decodeProjectionCheckFreshness(projectionCheckResult(reader.commit, []));
    // A stale target on another path, such as a shared agent-context file, leaves the module fresh.
    expect(reader.list({ freshness: decodeProjectionCheckFreshness(projectionCheckResult(reader.commit, ['AGENTS.md'])) }).modules[0].state.generated_summary).toBe('fresh');
    // A manifest-only difference still compared every target output, so the module is fresh.
    const manifestOnly = decodeProjectionCheckFreshness(projectionCheckResult(reader.commit, [], ['projection-manifest-changed']));
    expect(reader.detail(MODULE_ID, { freshness: manifestOnly }).state.generated_summary).toBe('fresh');
    expect(reader.list({ freshness: stale }).modules[0].state.generated_summary).toBe('stale');
    expect(reader.detail(MODULE_ID, { freshness: fresh }).state.generated_summary).toBe('fresh');
    expect(reader.reviewPrompt(MODULE_ID, { freshness: stale }).prompt).toContain('"generated_summary":"stale"');
    expect(reader.reviewPrompt(MODULE_ID).prompt).toContain('"generated_summary":"unknown"');
    // A check that failed for a reason that is not per target proves no module fresh.
    const incomplete = decodeProjectionCheckFreshness(projectionCheckResult(reader.commit, [], ['projection-manifest-missing']));
    expect(generatedSummaryState(incomplete, MODULE_DOC)).toBe('unknown');
    // A result without freshness keeps a valid receipt digest, so only the missing field fails.
    const { freshness: _freshness, receiptDigest: _digest, ...withoutFreshness } = projectionCheckResult(reader.commit, []);
    expect(() => decodeProjectionCheckFreshness({ ...withoutFreshness, receiptDigest: projectionResultReceiptDigest(withoutFreshness) })).toThrow('no freshness');
    // An uncommitted model edit keeps HEAD, so the check still applies; a new commit does not.
    const node = moduleNode(root); node.summary = 'Uncommitted summary.'; fixtureWrite(root, MODULE_NODE, fixtureYaml(node));
    expect(new ArchitectureModelReader(root).list({ freshness: stale }).modules[0].state.generated_summary).toBe('stale');
    fixtureCommit(root);
    expect(() => new ArchitectureModelReader(root).list({ freshness: stale })).toThrow('projection_check_commit_mismatch');
  });

  test('the prompt carries notes, source footprint, components and an optional backlog; uncommitted text stays out', () => {
    const root = repo();
    const node = moduleNode(root);
    node.notes = ['Readers never write.'];
    node.source.exclude = ['src/module/generated/**'];
    fixtureWrite(root, MODULE_NODE, fixtureYaml(node));
    const reader = new ArchitectureModelReader(root);
    expect(reader.reviewPrompt(MODULE_ID).prompt).not.toContain('\n\nBACKLOG\n');
    fixtureWrite(root, MODULE_DOC, '## 3. Decisions\nKeep one model authority.\n\n## 4. History\nOld.\n\n## Optimization Backlog\n- Split the committed reader.\n');
    fixtureCommit(root);
    const next = new ArchitectureModelReader(root), detail = next.detail(MODULE_ID);
    expect(detail.module.notes).toEqual(['Readers never write.']);
    expect(detail.module.source).toEqual({ include: ['src/module/**'], exclude: ['src/module/generated/**'] });
    expect(detail.module.components).toEqual([{ id: 'component.module.core', kind: 'component', name: 'Module Core', summary: 'Project facts.', source: { include: [], exclude: [] } }]);
    expect(decodeArchitectureModuleDetail(detail)).toEqual(detail);
    const packet = next.reviewPrompt(MODULE_ID);
    expect(packet.prompt).toContain('\n\nBACKLOG\n- Split the committed reader.');
    expect(packet.prompt).toContain('Readers never write.'); expect(packet.prompt).toContain('src/module/generated/**'); expect(packet.prompt).toContain('Project facts.');
    expect(packet.prompt).not.toContain('Old.');
    fixtureWrite(root, MODULE_DOC, '## Optimization Backlog\n- Uncommitted backlog item.\n');
    const dirty = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(dirty.prompt).toContain('Split the committed reader.'); expect(dirty.prompt).not.toContain('Uncommitted backlog item.');
    expect(dirty.worktree_dirty_paths).toEqual([MODULE_DOC]);
  });

  test('a docs anchors report adds the module stale citations only', () => {
    const root = repo(), reader = new ArchitectureModelReader(root);
    const report = decodeDocsAnchorsReport(anchorsReport());
    const plain = reader.reviewPrompt(MODULE_ID);
    expect(plain.prompt).not.toContain('\n\nSTALE CITATIONS\n'); expect(plain.sources.map(source => source.path)).not.toContain('anchors');
    const packet = reader.reviewPrompt(MODULE_ID, { anchors: report });
    expect(packet.prompt).toContain('\n\nSTALE CITATIONS\n'); expect(packet.prompt).toContain('src/module/read.ts:99');
    expect(packet.prompt).not.toContain('gone/other.ts');
    expect(packet.sources.find(source => source.path === 'anchors')).toMatchObject({ class: 'optional', disposition: 'included' });
    expect(packet.digest).not.toBe(plain.digest);
    expect(reader.reviewPrompt(MODULE_ID, { anchors: decodeDocsAnchorsReport(anchorsReport('src/module/core.ts')) }).digest).not.toBe(packet.digest);
    expect(() => decodeDocsAnchorsReport({ ...anchorsReport(), summary: { ...anchorsReport().summary, findings: 5 } })).toThrow('docs anchors report invalid');
    // Uncommitted document edits do not change the report the caller supplied.
    fixtureWrite(root, MODULE_DOC, '## 3. Decisions\nDirty.\n');
    const dirty = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID, { anchors: report });
    expect(dirty.prompt).toContain('src/module/read.ts:99'); expect(dirty.worktree_dirty_paths).toEqual([MODULE_DOC]);
  });

  test('every schema node kind is accepted and relations stay directed', () => {
    const root = repo();
    fixtureWrite(root, '.archcontext/model/nodes/interface.module.api.yaml', fixtureYaml({ schemaVersion: 'archcontext.node/v2', id: 'interface.module.api', kind: 'interface', name: 'Module API', status: 'active', summary: 'Public read API.' }));
    fixtureWrite(root, '.archcontext/model/relations/relation.module.api.yaml', fixtureYaml({ schemaVersion: 'archcontext.relation/v1', id: 'relation.module.api', kind: 'implements', source: 'component.module.core', target: 'interface.module.api', intent: 'Serve the API.' }));
    fixtureCommit(root);
    const reader = new ArchitectureModelReader(root);
    expect(reader.list().modules[0].state.model_valid).toBe('valid');
    const detail = reader.detail(MODULE_ID);
    expect(detail.graph.nodes.find(node => node.id === 'interface.module.api')).toMatchObject({ kind: 'interface', role: 'callee' });
    expect(detail.graph.edges.find(edge => edge.relation_kind === 'implements')).toMatchObject({ source: 'component.module.core', target: 'interface.module.api', direction: 'directed' });
    expect(decodeArchitectureModuleDetail(detail)).toEqual(detail);
    expect(reader.reviewPrompt(MODULE_ID).prompt).toContain('interface.module.api');
    // An uncommitted node of another kind is reported as dirty model work, not read.
    fixtureWrite(root, '.archcontext/model/nodes/event.module.read.yaml', fixtureYaml({ schemaVersion: 'archcontext.node/v2', id: 'event.module.read', kind: 'event', name: 'Read', status: 'active', summary: 'Read event.' }));
    const dirty = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(dirty.worktree_dirty_paths).toEqual(['.archcontext/model/nodes/event.module.read.yaml']);
    expect(dirty.prompt).not.toContain('Read event.');
  });

  test('unrelated plan names do not block reads; a linked unsafe name fails closed', () => {
    const root = repo();
    fixtureWrite(root, 'plans/plan-a\\b.md', '> **Status**: Draft\n');
    fixtureCommit(root);
    const reader = new ArchitectureModelReader(root);
    expect(reader.list().modules[0].state.model_valid).toBe('valid');
    expect(reader.reviewPrompt(MODULE_ID).capability_id).toBe(MODULE_ID);
    expect(reader.detail(MODULE_ID).linked_docs.map(doc => doc.path)).toEqual(['plans/plan-test.md']);
    fixtureWrite(root, 'plans/plan-c\\d.md', `> **Capability ID**: ${MODULE_ID}\n> **Status**: Draft\n`);
    expect(new ArchitectureModelReader(root).detail(MODULE_ID).linked_docs).toHaveLength(1);
    fixtureCommit(root);
    expect(() => new ArchitectureModelReader(root).detail(MODULE_ID)).toThrow('path_invalid');
  });

  test('the dirty scope covers the model directory; an uncommitted capability has its own error', () => {
    const root = repo(), next = 'capability.test.next';
    const node = { ...moduleNode(root), id: next, name: 'Next Module', source: { include: ['src/next/**'] } };
    fixtureWrite(root, '.archcontext/model/nodes/capability.test.next.yaml', fixtureYaml(node));
    const reader = new ArchitectureModelReader(root);
    expect(reader.list().modules.map(module => module.id)).toEqual([MODULE_ID]);
    expect(() => reader.reviewPrompt(next)).toThrow('capability_uncommitted');
    expect(() => reader.reviewPrompt('capability.test.absent')).toThrow('capability_not_found');
    expect(reader.reviewPrompt(MODULE_ID).worktree_dirty_paths).toEqual(['.archcontext/model/nodes/capability.test.next.yaml']);
    const broken = '.archcontext/model/nodes/capability.test.broken.yaml';
    fixtureWrite(root, broken, 'id: [broken');
    expect(() => reader.reviewPrompt(next)).toThrow('capability_not_found');
    rmSync(join(root, broken));
    fixtureCommit(root);
    const committed = new ArchitectureModelReader(root);
    expect(committed.list().modules.map(module => module.id)).toEqual([MODULE_ID, next]);
    expect(committed.reviewPrompt(next).capability_id).toBe(next);
  });

  test('the review diff keeps the changed paths that archctx resolve assigns to the module', () => {
    const root = repo();
    const node = moduleNode(root); node.source.exclude = ['src/module/generated/**'];
    fixtureWrite(root, MODULE_NODE, fixtureYaml(node));
    fixtureWrite(root, '.archcontext/model/nodes/component.module.extra.yaml', fixtureYaml({ schemaVersion: 'archcontext.node/v2', id: 'component.module.extra', kind: 'component', name: 'Extra', status: 'active', summary: 'Extra glob.', parent: MODULE_ID, source: { include: ['lib/extra/**'] } }));
    fixtureWrite(root, 'lib/extra/y.ts', 'export const y = 1;\n'); fixtureWrite(root, 'src/module/generated/x.ts', 'export const x = 1;\n');
    const base = fixtureCommit(root);
    fixtureWrite(root, 'src/module/read.ts', 'export const read = () => 2;\n'); fixtureWrite(root, 'lib/extra/y.ts', 'export const y = 2; // COMPONENT GLOB\n');
    fixtureWrite(root, 'src/module/generated/x.ts', 'export const x = 2; // EXCLUDED\n'); fixtureWrite(root, 'unrelated.ts', 'OUTSIDE DIFF\n');
    const head = fixtureCommit(root);
    const packet = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID, { base, head });
    expect(packet.prompt).toContain('export const read = () => 2;'); expect(packet.prompt).toContain('COMPONENT GLOB');
    expect(packet.prompt).not.toContain('EXCLUDED'); expect(packet.prompt).not.toContain('OUTSIDE DIFF');
    // Uncommitted edits never enter the diff between two commits.
    fixtureWrite(root, 'lib/extra/y.ts', 'UNCOMMITTED EDIT\n');
    const dirty = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID, { base, head });
    expect(dirty.prompt).toContain('COMPONENT GLOB'); expect(dirty.prompt).not.toContain('UNCOMMITTED EDIT');
    // A diff with no owned path is empty, never the whole repository.
    fixtureWrite(root, 'lib/extra/y.ts', 'export const y = 2; // COMPONENT GLOB\n');
    fixtureWrite(root, 'unrelated.ts', 'ONLY UNRELATED\n');
    const unrelated = fixtureCommit(root);
    expect(new ArchitectureModelReader(root).reviewPrompt(MODULE_ID, { base: head, head: unrelated }).prompt).not.toContain('ONLY UNRELATED');
  });

  test('includes committed active refactor decisions for the module without changing model_sha256, and fails closed on malformed decision files', async () => {
    const { serializeRefactorDecision } = await import('archctx-contracts');
    const root = repo();
    const baseline = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    const recAccepted = 'recommendation.4aa8477d81e9d473';
    const recRejected = 'recommendation.1111222233334444';
    const makeDecision = (id: string, status: 'accepted' | 'rejected', nodeId: string) => serializeRefactorDecision({
      schemaVersion: 'archcontext.refactor-decision/v1',
      namespace: 'product.test',
      recommendationId: id,
      fingerprint: `sha256:${'5'.repeat(64)}`,
      fingerprintSchemaVersion: 'archcontext.recommendation-fingerprint/v3',
      category: 'structural_observation',
      kind: 'cycle',
      subject: {
        selectorKind: 'repository',
        stableKey: `pair:${nodeId}|capability.other.peer`,
        subjectSelectorId: 'subject.repository.b7c61fc13826e1e3',
      },
      affectedNodeIds: [nodeId, 'capability.other.peer'].sort(),
      affectedNodeCount: 2,
      regressesFrom: null,
      status,
      observationMetrics: { thinDirectionEdgeCount: 2, totalEdgeCount: 5 },
      reason: status === 'accepted' ? 'Break thin edge in next sprint.' : 'Intentional seam.',
      actor: { kind: 'cli', id: 'developer' },
      decidedAt: '2026-11-21T00:00:00.000Z',
      provenance: {
        headSha: '0'.repeat(40),
        assessmentDigest: `sha256:${'3'.repeat(64)}`,
        baselineSnapshotDigest: `sha256:${'b'.repeat(64)}`,
      },
    });
    fixtureWrite(root, `.archcontext/refactor-decisions/${recAccepted}.json`, makeDecision(recAccepted, 'accepted', MODULE_ID));
    fixtureWrite(root, `.archcontext/refactor-decisions/${recRejected}.json`, makeDecision(recRejected, 'rejected', MODULE_ID));
    fixtureCommit(root);

    const withDecision = new ArchitectureModelReader(root).reviewPrompt(MODULE_ID);
    expect(withDecision.model_sha256).toBe(baseline.model_sha256);
    expect(withDecision.prompt).toContain('REFACTOR DECISIONS');
    expect(withDecision.prompt).toContain(recAccepted);
    expect(withDecision.prompt).toContain('Break thin edge in next sprint.');
    expect(withDecision.prompt).not.toContain(recRejected);
    expect(withDecision.sources.map((s) => s.path)).toContain(`.archcontext/refactor-decisions/${recAccepted}.json`);

    fixtureWrite(root, '.archcontext/refactor-decisions/recommendation.deadbeefdeadbeef.json', '{ malformed\n');
    fixtureCommit(root);
    expect(() => new ArchitectureModelReader(root)).toThrow('model_invalid: .archcontext/refactor-decisions/recommendation.deadbeefdeadbeef.json');
  });
});

describe('offline review-input document and packet rendering (#3861)', () => {
  const HEAD = 'a'.repeat(40);
  const PREV = 'b'.repeat(40);

  test('renders strictly four redacted parts, excludes third-party chatter/emails, and handles GitHub failures', () => {
    const doc = renderReviewInputDocument({
      pr: 42,
      round: 2,
      head_sha: HEAD,
      is_draft: true,
      closed_issues: [101, 102],
      issue_reads: [
        {
          status: 'observed',
          issue: 101,
          title: 'Offline packet',
          body: [
            '## Goal',
            'Keep reviewers offline.',
            'demo_secret_goal=top-secret-goal',
            '',
            '## Current state',
            'Should be omitted from Part 1.',
            '',
            '## Do',
            'Write .repo-harness/review-input/42-2.md.',
            '',
            '## Acceptance',
            'No secrets leaked.',
            '',
            '## Out of scope',
            'Model routing.',
          ].join('\n'),
        },
        { status: 'unavailable', issue: 102, reason: 'gh issue view #102 failed: HTTP 502' },
      ],
      pr_body: {
        status: 'observed',
        text: 'Closes #101, #102\ndemo_secret_pr_key: "super-secret-pr-value"\n\nRollback: git revert <sha>',
      },
      comments: {
        truncated: false,
        comments: [
          {
            url: 'https://github.com/o/r/pull/42#issuecomment-1',
            created_at: '2026-12-03T10:00:00Z',
            author_association: 'NONE',
            body: 'Third party noise from outsider@example.com should never appear',
          },
          {
            url: 'https://github.com/o/r/pull/42#issuecomment-2',
            created_at: '2026-12-03T10:05:00Z',
            author_association: 'OWNER',
            body: [
              'repo-harness acceptance record',
              'Seat: reviewer',
              'Claim: https://github.com/o/r/pull/42#issuecomment-9',
              'Model relation: same-family',
              '',
              '| Round | Role | Subject | Verdict |',
              '|---|---|---|---|',
              `| 1 | reviewer (claude-opus-5-5) | ${PREV} | FAIL |`,
              '',
              'Findings:',
              '- P1 f1 at src/a.ts:12: demo_secret_finding=leak-value',
            ].join('\n'),
          },
          {
            url: 'https://github.com/o/r/pull/42#issuecomment-3',
            created_at: '2026-12-03T10:06:00Z',
            author_association: 'OWNER',
            body: [
              'repo-harness acceptance disposition',
              'Record: https://github.com/o/r/pull/42#issuecomment-2',
              `Subject: ${PREV}`,
              'Findings: f1',
              'Decision: https://github.com/o/r/pull/42#issuecomment-4',
            ].join('\n'),
          },
        ],
      },
      open_threads: {
        status: 'observed',
        threads: [{ id: 'PRRT_kwDO_1', round: 1, finding: 'P1 f1', url: 'https://github.com/o/r/pull/42#discussion_r1' }],
      },
      required_check: { status: 'success', completed_at: '2026-12-03T10:10:00Z', contexts: [{ name: 'Required / CI', status: 'success' }] },
      draft_fast_check: { status: 'failure', completed_at: '2026-12-03T10:09:00Z', contexts: [{ name: 'Typecheck', status: 'failure' }] },
    });

    expect(doc).not.toContain('codegraph:');
    expect(doc).toContain('## 1. Closed Issues');
    expect(doc).toContain('#### Goal\nKeep reviewers offline.');
    expect(doc).toContain('#### Do\nWrite .repo-harness/review-input/42-2.md.');
    expect(doc).toContain('#### Acceptance\nNo secrets leaked.');
    expect(doc).toContain('#### Out of scope\nModel routing.');
    expect(doc).not.toContain('Should be omitted from Part 1.');
    expect(doc).toContain('### Issue #102\n\nunavailable: gh issue view #102 failed: HTTP 502');
    expect(doc).toContain('## 2. PR Body');
    expect(doc).toContain('Rollback: git revert <sha>');
    expect(doc).toContain('## 3. Earlier-Round Protocol Findings and Dispositions');
    expect(doc).toContain(`- Round 1 | reviewer | FAIL | Subject ${PREV}`);
    expect(doc).toContain('- Disposition https://github.com/o/r/pull/42#issuecomment-3 | Record 2 | Subject');
    expect(doc).toContain('- PRRT_kwDO_1 | P1 f1 (round 1)');
    expect(doc).not.toContain('outsider@example.com');
    expect(doc).not.toContain('Third party noise');
    expect(doc).toContain('## 4. CI Status for Subject SHA');
    expect(doc).toContain('Required / CI: success');
    expect(doc).toContain('Draft fast check: failure');

    for (const secretValue of ['top-secret-goal', 'super-secret-pr-value', 'leak-value']) {
      expect(doc).not.toContain(secretValue);
    }
    expect(doc).toContain('demo_secret_goal=[REDACTED]');
    expect(doc).toContain('demo_secret_pr_key: [REDACTED]');
    expect(doc).toContain('demo_secret_finding=[REDACTED]');

    const packet = reviewPacket(
      {
        pr: 42,
        action: 'start',
        head_ref: 'feat/42',
        head_sha: HEAD,
        tier: 'medium',
        round: 2,
        seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: PREV }],
        writer_models: [],
        writer_family: 'anthropic',
      },
      { seat: 'gatekeeper', reviewer_family: 'openai', delta_from: PREV },
      'codex',
      { status: 'observed', threads: [] },
    );
    expect(packet).toContain(`Read ${reviewInputRelativePath(42, 2)} first (online fallback: gh pr view 42 --comments). You are read-only.`);
    expect(packet).not.toContain('codegraph:');
  });

  test('redacts .netrc passwords cleanly without mangling password prose and parses AST section headings (#3861 F3/F7)', () => {
    const netrcDoc = renderReviewInputDocument({
      pr: 43,
      round: 1,
      head_sha: HEAD,
      closed_issues: [103],
      issue_reads: [
        {
          status: 'observed',
          issue: 103,
          title: 'AST + .netrc',
          body: [
            '## Goal ##',
            'Keep `Goal` section.',
            'machine issue.example.test',
            '  login ci-bot',
            '  password netrc-issue-secret # comment',
            '',
            '## Current state',
            '```markdown',
            '## Acceptance',
            'FAKE_FENCED_ACCEPTANCE',
            '```',
            '',
            'Acceptance',
            '---',
            '- Real AST acceptance item',
            '',
            '## Out of scope',
            'Keep the password check fails and Change your login password when ready prose intact.',
          ].join('\n'),
        },
      ],
      pr_body: {
        status: 'observed',
        text: 'machine pr.example.test login alice password "netrc-pr-secret"\ndefault login bob password netrc-default-pw\nthe password check fails',
      },
      comments: { truncated: false, comments: [] },
      required_check: { status: 'success', completed_at: '2026-12-03T10:10:00Z', contexts: [] },
    });

    for (const secretValue of ['netrc-issue-secret', 'netrc-pr-secret', 'netrc-default-pw']) {
      expect(netrcDoc).not.toContain(secretValue);
    }
    expect(netrcDoc).toContain('password [REDACTED] # comment');
    expect(netrcDoc).toContain('machine pr.example.test login alice password [REDACTED]');
    expect(netrcDoc).toContain('default login bob password [REDACTED]');
    expect(netrcDoc).toContain('the password check fails and Change your login password when ready prose intact.');
    expect(netrcDoc).toContain('#### Acceptance\n- Real AST acceptance item');
    expect(netrcDoc).not.toContain('FAKE_FENCED_ACCEPTANCE');

    const extracted = extractIssueReviewSections([
      '## Goal ##',
      'Top goal.',
      '```md',
      '## Acceptance',
      'Fake fenced.',
      '```',
      '',
      'Acceptance',
      '---',
      '- Real item.',
    ].join('\n'));
    expect(extracted.Goal).toContain('Top goal.');
    expect(extracted.Acceptance).toBe('- Real item.');

    // Line-wrapped `.netrc` password and linear-time scan over repeated quoted `login` tokens (`O(n)`).
    const wrapped = redactReviewInputText('machine example.invalid\nlogin example-user\npassword\n  wrapped-netrc-secret');
    expect(wrapped).toBe('machine example.invalid\nlogin example-user\npassword\n  [REDACTED]');
    expect(wrapped).not.toContain('wrapped-netrc-secret');
    expect(redactReviewInputText('default settings leave login enabled\npassword field is required')).toBe(
      'default settings leave login enabled\npassword field is required',
    );
    const buildAdversarial = (n: number) => `machine "example.invalid" ${'login "test" '.repeat(n)}note`;
    const smallAdversarial = buildAdversarial(125);
    const adversarial = buildAdversarial(500);
    const adversarialOut = redactReviewInputText(adversarial);
    expect(adversarialOut).toBe(adversarial);
    assertLinearRedactionScaling(
      'netrc-quoted-login [redactReviewInputText]',
      () => { redactReviewInputText(smallAdversarial); },
      () => { redactReviewInputText(adversarial); },
    );
  });

  test('redacts escaped quotes and blank-line wrapped .netrc passwords and avoids catastrophic emphasis parsing (#3861 R2-1/R2-2)', () => {
    const escapedDq = redactReviewInputText('machine example.invalid login alice password "abc\\"secret"');
    expect(escapedDq).toBe('machine example.invalid login alice password [REDACTED]');
    expect(escapedDq).not.toContain('secret');

    const escapedSq = redactReviewInputText("machine example.invalid login alice password 'abc\\'secret'");
    expect(escapedSq).toBe('machine example.invalid login alice password [REDACTED]');
    expect(escapedSq).not.toContain('secret');

    const escapedBs = redactReviewInputText('machine example.invalid login alice password "abc\\\\" next');
    expect(escapedBs).toBe('machine example.invalid login alice password [REDACTED] next');

    const blankLineWrapped = redactReviewInputText('machine example.invalid\nlogin example-user\npassword\n\n  blank-line-secret');
    expect(blankLineWrapped).toBe('machine example.invalid\nlogin example-user\npassword\n\n  [REDACTED]');
    expect(blankLineWrapped).not.toContain('blank-line-secret');

    const commentAndBlankWrapped = redactReviewInputText('machine example.invalid\nlogin example-user\npassword\n\n# netrc comment\n  comment-blank-secret');
    expect(commentAndBlankWrapped).toBe('machine example.invalid\nlogin example-user\npassword\n\n# netrc comment\n  [REDACTED]');
    expect(commentAndBlankWrapped).not.toContain('comment-blank-secret');

    expect(redactReviewInputText('machine example.invalid\nlogin example-user\n\npassword field is required')).toBe(
      'machine example.invalid\nlogin example-user\n\npassword field is required',
    );

    // Blank-line-separated stanza `password`, Python `_netrclex` `user` + escaped space + multi-line double quote parity (#3869 Codex P1).
    expect(redactReviewInputText('machine example.invalid\nlogin alice\n\npassword\n  actual-secret')).toBe(
      'machine example.invalid\nlogin alice\n\npassword\n  [REDACTED]',
    );
    expect(redactReviewInputText('default\n\npassword\n  default-blank-secret')).toBe(
      'default\n\npassword\n  [REDACTED]',
    );
    expect(redactReviewInputText('machine example.invalid\nuser alice\npassword my\\ secret')).toBe(
      'machine example.invalid\nuser alice\npassword [REDACTED]',
    );
    expect(redactReviewInputText('user password prose stays intact')).toBe('user password prose stays intact');
    expect(redactReviewInputText('machine example.invalid\nlogin alice\npassword "part1\npart2"')).toBe(
      'machine example.invalid\nlogin alice\npassword [REDACTED]',
    );
    expect(redactReviewInputText('```netrc\nmachine example.invalid\nlogin alice\npassword "unclosed\n```\nprose stays intact')).toBe(
      '```netrc\nmachine example.invalid\nlogin alice\npassword [REDACTED]\n```\nprose stays intact',
    );

    const buildRepeatedUnclosedFenced = (n: number) => '```netrc\nmachine example.invalid\nlogin alice\npassword "unclosed\n```\n'.repeat(n);
    const smallRepeatedUnclosedFenced = buildRepeatedUnclosedFenced(125);
    const repeatedUnclosedFenced = buildRepeatedUnclosedFenced(500);
    const repeatedUnclosedFencedOut = redactReviewInputText(repeatedUnclosedFenced);
    expect(repeatedUnclosedFencedOut).not.toContain('unclosed');
    assertLinearRedactionScaling(
      'netrc-repeated-unclosed-fenced [redactReviewInputText]',
      () => { redactReviewInputText(smallRepeatedUnclosedFenced); },
      () => { redactReviewInputText(repeatedUnclosedFenced); },
    );

    const buildLongUnclosed = (n: number) => `\`\`\`netrc\nmachine example.invalid\nlogin alice\npassword "unclosed\n${'prose line without quotes\n'.repeat(n)}\`\`\`\nlater "quote" stays intact`;
    const smallLongUnclosed = buildLongUnclosed(125);
    const longUnclosed = buildLongUnclosed(500);
    const longUnclosedOut = redactReviewInputText(longUnclosed);
    expect(longUnclosedOut).not.toContain('unclosed');
    expect(longUnclosedOut).toContain('later "quote" stays intact');
    assertLinearRedactionScaling(
      'netrc-long-unclosed [redactReviewInputText]',
      () => { redactReviewInputText(smallLongUnclosed); },
      () => { redactReviewInputText(longUnclosed); },
    );

    const buildUnfencedLongUnclosed = (n: number) => `machine example.invalid\nlogin alice\npassword "unclosed\n${'prose line without double quotes\n'.repeat(n)}`;
    const smallUnfencedLongUnclosed = buildUnfencedLongUnclosed(125);
    const unfencedLongUnclosed = buildUnfencedLongUnclosed(500);
    const unfencedLongUnclosedOut = redactReviewInputText(unfencedLongUnclosed);
    expect(unfencedLongUnclosedOut).toBe(`machine example.invalid\nlogin alice\npassword [REDACTED]\n${'prose line without double quotes\n'.repeat(500)}`);
    assertLinearRedactionScaling(
      'netrc-unfenced-long-unclosed [redactReviewInputText]',
      () => { redactReviewInputText(smallUnfencedLongUnclosed); },
      () => { redactReviewInputText(unfencedLongUnclosed); },
    );

    // All 6 sibling `.netrc` redaction classes across fenced/unfenced, inline backticks, escaped newlines, fences inside multiline quotes, adjacent quoted values, and blockquotes (#3869 R1 P1).
    const siblingCases: readonly (readonly [string, string, string])[] = [
      [
        'fenced unquoted #secret',
        '```netrc\nmachine ex.test\nlogin alice\npassword #hash-sec-1\n```',
        '```netrc\nmachine ex.test\nlogin alice\npassword [REDACTED]\n```',
      ],
      [
        'indented next-line #secret',
        'machine ex.test\nlogin alice\npassword\n  #indented-hash-sec',
        'machine ex.test\nlogin alice\npassword\n  [REDACTED]',
      ],
      [
        'col-0 next-line #secret',
        'machine ex.test\nlogin alice\npassword\n#col0-hash-sec',
        'machine ex.test\nlogin alice\npassword\n[REDACTED]',
      ],
      [
        'default #secret',
        'default\npassword #default-hash-sec',
        'default\npassword [REDACTED]',
      ],
      [
        'post-blank #secret',
        'machine ex.test\nlogin alice\n\npassword #blank-hash-sec',
        'machine ex.test\nlogin alice\n\npassword [REDACTED]',
      ],
      [
        'lone # password',
        'machine ex.test\nlogin alice\npassword #',
        'machine ex.test\nlogin alice\npassword [REDACTED]',
      ],
      [
        'leading backtick password (unfenced)',
        'machine ex.test\nlogin alice\npassword `bt-secret',
        'machine ex.test\nlogin alice\npassword [REDACTED]',
      ],
      [
        'embedded backtick password (fenced)',
        '```netrc\nmachine ex.test\nlogin alice\npassword `abc`def\n```',
        '```netrc\nmachine ex.test\nlogin alice\npassword [REDACTED]\n```',
      ],
      [
        'inline single-backtick span',
        '`machine ex.test login alice password inline-sec-1`',
        '`machine ex.test login alice password [REDACTED]`',
      ],
      [
        'inline double-backtick span with literal backtick',
        '``machine ex.test login alice password `inline-bt-sec``',
        '``machine ex.test login alice password [REDACTED]``',
      ],
      [
        'escaped LF in unquoted password',
        'machine ex.test\nlogin alice\npassword abc\\\ndef-lf-sec',
        'machine ex.test\nlogin alice\npassword [REDACTED]',
      ],
      [
        'escaped CRLF in unquoted password',
        'machine ex.test\nlogin alice\npassword abc\\\r\ndef-crlf-sec',
        'machine ex.test\nlogin alice\npassword [REDACTED]',
      ],
      [
        'escaped LF inside double-quoted password',
        'machine ex.test\nlogin alice\npassword "abc\\\ndef-q-sec"',
        'machine ex.test\nlogin alice\npassword [REDACTED]',
      ],
      [
        '4-backtick fence containing ``` inside multiline double-quoted password',
        '````markdown\nmachine ex.test\nlogin alice\npassword "a\n```\nb-fence4-sec"\n````',
        '````markdown\nmachine ex.test\nlogin alice\npassword [REDACTED]\n````',
      ],
      [
        'tilde fence containing ``` inside multiline double-quoted password',
        '~~~netrc\nmachine ex.test\nlogin alice\npassword "a\n```\nb-tilde-sec"\n~~~',
        '~~~netrc\nmachine ex.test\nlogin alice\npassword [REDACTED]\n~~~',
      ],
      [
        '3-backtick fence containing ```tag inside multiline double-quoted password',
        '```netrc\nmachine ex.test\nlogin alice\npassword "a\n```tag\nb-tag-sec"\n```',
        '```netrc\nmachine ex.test\nlogin alice\npassword [REDACTED]\n```',
      ],
      [
        'unfenced multiline double-quoted password across bare unclosed ```',
        'machine ex.test\nlogin alice\npassword "a\n```\nb-unfenced-sec"',
        'machine ex.test\nlogin alice\npassword [REDACTED]',
      ],
      [
        'post-blank quoted password directly followed by login',
        'machine ex.test\nlogin alice\n\npassword "adj-sec-1"login bob\npassword adj-sec-2',
        'machine ex.test\nlogin alice\n\npassword [REDACTED]login bob\npassword [REDACTED]',
      ],
      [
        'post-blank quoted password directly followed by password',
        'machine ex.test\nlogin alice\n\npassword "adj-sec-a"password "adj-sec-b"',
        'machine ex.test\nlogin alice\n\npassword [REDACTED]password [REDACTED]',
      ],
      [
        'post-blank quoted password directly followed by #comment',
        'machine ex.test\nlogin alice\n\npassword "adj-sec-c"#comment',
        'machine ex.test\nlogin alice\n\npassword [REDACTED]#comment',
      ],
      [
        'post-blank quoted password prose stays unredacted',
        'machine ex.test\nlogin alice\n\npassword "sec" is required',
        'machine ex.test\nlogin alice\n\npassword "sec" is required',
      ],
      [
        'block-quoted stanza with #secret',
        '> machine ex.test\n> login alice\n> password #bq-hash-sec',
        '> machine ex.test\n> login alice\n> password [REDACTED]',
      ],
      [
        'block-quoted fenced stanza',
        '> ```netrc\n> machine ex.test\n> login alice\n> password bq-fenced-sec\n> ```',
        '> ```netrc\n> machine ex.test\n> login alice\n> password [REDACTED]\n> ```',
      ],
      [
        'nested block-quoted stanza',
        '> > machine ex.test\n> > login alice\n> > password nested-bq-sec',
        '> > machine ex.test\n> > login alice\n> > password [REDACTED]',
      ],
      [
        'block-quoted blank line before wrapped password',
        '> machine ex.test\n> login alice\n>\n> password\n>   bq-blank-sec',
        '> machine ex.test\n> login alice\n>\n> password\n>   [REDACTED]',
      ],
      [
        'block-quoted multiline double-quoted password',
        '> machine ex.test\n> login alice\n> password "bq-line1\n> bq-line2"',
        '> machine ex.test\n> login alice\n> password [REDACTED]',
      ],
      [
        'block-quoted escaped newline password',
        '> machine ex.test\n> login alice\n> password bq-esc1\\\n> bq-esc2',
        '> machine ex.test\n> login alice\n> password [REDACTED]',
      ],
      [
        'fenced next-line >SAMPLE (#3869 R2 PRRT_kwDORrcbFc6_YXKZ)',
        '```netrc\nmachine example.invalid\nlogin alice\npassword\n>SAMPLE\n```',
        '```netrc\nmachine example.invalid\nlogin alice\npassword\n[REDACTED]\n```',
      ],
      [
        'fenced multiline quoted > synthetic-sentinel (#3869 R2 PRRT_kwDORrcbFc6_YXKZ)',
        '```netrc\nmachine example.invalid\nlogin alice\npassword "prefix\n> synthetic-sentinel"\n```',
        '```netrc\nmachine example.invalid\nlogin alice\npassword [REDACTED]\n```',
      ],
      [
        'block-quoted fenced extra >SAMPLE (#3869 R2 PRRT_kwDORrcbFc6_YXKZ)',
        '> ```netrc\n> machine example.invalid\n> login alice\n> password\n> >SAMPLE\n> ```',
        '> ```netrc\n> machine example.invalid\n> login alice\n> password\n> [REDACTED]\n> ```',
      ],
      [
        'unfenced next-line >SAMPLE (#3869 R2 PRRT_kwDORrcbFc6_YXKZ)',
        'machine example.invalid\nlogin alice\npassword\n>SAMPLE',
        'machine example.invalid\nlogin alice\npassword\n[REDACTED]',
      ],
      [
        'unfenced multiline quoted > synthetic-sentinel (#3869 R2 PRRT_kwDORrcbFc6_YXKZ)',
        'machine example.invalid\nlogin alice\npassword "prefix\n> synthetic-sentinel"',
        'machine example.invalid\nlogin alice\npassword [REDACTED]',
      ],
      [
        'plain password\\n~~~SAMPLE without later fence (#3869 R2 PRRT_kwDORrcbFc6_YXKf)',
        'machine example.invalid\nlogin alice\npassword\n~~~SAMPLE',
        'machine example.invalid\nlogin alice\npassword\n[REDACTED]',
      ],
      [
        'plain password\\n~~~SAMPLE followed by unrelated fenced block (#3869 R2 PRRT_kwDORrcbFc6_YXKf)',
        'machine example.invalid\nlogin alice\npassword\n~~~SAMPLE\n\n~~~bash\necho hi\n~~~',
        'machine example.invalid\nlogin alice\npassword\n[REDACTED]\n\n~~~bash\necho hi\n~~~',
      ],
      [
        'plain password\\n```SAMPLE (#3869 R2 PRRT_kwDORrcbFc6_YXKf)',
        'machine example.invalid\nlogin alice\npassword\n```SAMPLE',
        'machine example.invalid\nlogin alice\npassword\n[REDACTED]',
      ],
      [
        'plain password\\n\\n~~~SAMPLE (#3869 R2 PRRT_kwDORrcbFc6_YXKf)',
        'machine example.invalid\nlogin alice\npassword\n\n~~~SAMPLE',
        'machine example.invalid\nlogin alice\npassword\n\n[REDACTED]',
      ],
      [
        'default\\npassword\\n~~~SAMPLE (#3869 R2 PRRT_kwDORrcbFc6_YXKf)',
        'default\npassword\n~~~SAMPLE',
        'default\npassword\n[REDACTED]',
      ],
      [
        'login\\n~~~alice continuation (#3869 R2 PRRT_kwDORrcbFc6_YXKf)',
        'login\n~~~alice\npassword SAMPLE',
        'login\n~~~alice\npassword [REDACTED]',
      ],
      [
        'machine\\n~~~ex continuation (#3869 R2 PRRT_kwDORrcbFc6_YXKf)',
        'machine\n~~~ex\nlogin alice\npassword SAMPLE',
        'machine\n~~~ex\nlogin alice\npassword [REDACTED]',
      ],
      [
        'unclosed ~~~Notes followed by parenthesized inline backticks (#3869 R2 PRRT_kwDORrcbFc6_YXKf)',
        '~~~Notes\nExample (`machine ex login a password SAMPLE`).',
        '~~~Notes\nExample (`machine ex login a password [REDACTED]`).',
      ],
      [
        'parenthesized inline backtick span (#3869 R2 PRRT_kwDORrcbFc6_YXKj)',
        'Example (`machine example.invalid login alice password SAMPLE`).',
        'Example (`machine example.invalid login alice password [REDACTED]`).',
      ],
      [
        'parenthesized double-quoted inline backtick span (#3869 R2 PRRT_kwDORrcbFc6_YXKj)',
        'Example ("`machine example.invalid login alice password SAMPLE`").',
        'Example ("`machine example.invalid login alice password [REDACTED]`").',
      ],
      [
        'single-quoted inline backtick span (#3869 R2 PRRT_kwDORrcbFc6_YXKj)',
        "Example '`machine example.invalid login alice password SAMPLE`'",
        "Example '`machine example.invalid login alice password [REDACTED]`'",
      ],
      [
        'embedded word-adjacent inline backtick span (#3869 R2 PRRT_kwDORrcbFc6_YXKj)',
        'foo`machine example.invalid login alice password SAMPLE`bar',
        'foo`machine example.invalid login alice password [REDACTED]`bar',
      ],
      [
        'multiline inline backtick span inside parentheses (#3869 R2 PRRT_kwDORrcbFc6_YXKj)',
        'Example (`machine example.invalid\nlogin alice\npassword SAMPLE`).',
        'Example (`machine example.invalid\nlogin alice\npassword [REDACTED]`).',
      ],
      [
        'double-backtick parenthesized inline span with backtick password (#3869 R2 PRRT_kwDORrcbFc6_YXKj)',
        'Example (``machine example.invalid login alice password `SAMPLE``).',
        'Example (``machine example.invalid login alice password [REDACTED]``).',
      ],
    ];
    for (const [label, input, expected] of siblingCases) {
      expect(redactReviewInputText(input), label).toBe(expected);
    }

    // R2 P1 end-to-end packet rendering check across both linked issue `## Goal` and PR body.
    const r2PacketDoc = renderReviewInputDocument({
      pr: 45,
      round: 2,
      head_sha: HEAD,
      closed_issues: [105],
      issue_reads: [
        {
          status: 'observed',
          issue: 105,
          title: 'R2 redaction triggers',
          body: [
            '## Goal',
            '```netrc',
            'machine issue1.invalid',
            'login alice',
            'password',
            '>ISSUE_GT_SECRET',
            '```',
            '',
            'machine issue2.invalid',
            'login alice',
            'password',
            '~~~ISSUE_TILDE_SECRET',
            '',
            'Example (`machine issue3.invalid login alice password ISSUE_PAREN_SECRET`).',
          ].join('\n'),
        },
      ],
      pr_body: {
        status: 'observed',
        text: [
          '> ```netrc',
          '> machine pr1.invalid',
          '> login alice',
          '> password "prefix',
          '> > PR_BQ_SENTINEL"',
          '> ```',
          '',
          'machine pr2.invalid',
          'login alice',
          'password',
          '```PR_BT_SECRET',
          '',
          'Example ("`machine pr3.invalid login alice password PR_PAREN_SECRET`").',
        ].join('\n'),
      },
      comments: { truncated: false, comments: [] },
      required_check: { status: 'success', completed_at: '2026-12-03T10:10:00Z', contexts: [] },
    });
    for (const sentinel of [
      'ISSUE_GT_SECRET',
      'ISSUE_TILDE_SECRET',
      'ISSUE_PAREN_SECRET',
      'PR_BQ_SENTINEL',
      'PR_BT_SECRET',
      'PR_PAREN_SECRET',
    ]) {
      expect(r2PacketDoc).not.toContain(sentinel);
    }
    expect(r2PacketDoc).toContain('Example (`machine issue3.invalid login alice password [REDACTED]`).');
    expect(r2PacketDoc).toContain('Example ("`machine pr3.invalid login alice password [REDACTED]`").');

    // #295 / PRRT_kwDORrcbFc6_Y9ZL: quoted and backslash-escaped .netrc keyword tokens.
    const quotedCodexOut = redactReviewInputText('machine example.org login alice "password" "credential-sentinel-123"');
    expect(quotedCodexOut).not.toContain('credential-sentinel-123');
    expect(quotedCodexOut).toBe('machine example.org login alice "password" [REDACTED]');

    const adjCloseOut = redactReviewInputText('machine example.org login alice "password""credential-sentinel-123"');
    expect(adjCloseOut).not.toContain('credential-sentinel-123');
    expect(adjCloseOut).toBe('machine example.org login alice "password"[REDACTED]');

    const adjUnquotedOut = redactReviewInputText('machine example.org login alice "password"credential-sentinel-123');
    expect(adjUnquotedOut).not.toContain('credential-sentinel-123');
    expect(adjUnquotedOut).toBe('machine example.org login alice "password"[REDACTED]');

    const multiBlankAdjOut = redactReviewInputText('machine example.org\nlogin alice\n\n"password""credential-sentinel-123"');
    expect(multiBlankAdjOut).not.toContain('credential-sentinel-123');
    expect(multiBlankAdjOut).toBe('machine example.org\nlogin alice\n\n"password"[REDACTED]');

    const multiSeqAdjOut = redactReviewInputText('machine example.org\nlogin alice\n\n"password""sec-sentinel""login"bob');
    expect(multiSeqAdjOut).not.toContain('sec-sentinel');
    expect(multiSeqAdjOut).toBe('machine example.org\nlogin alice\n\n"password"[REDACTED]"login"bob');

    const quotedEscapedPairs: Array<[string, string, string]> = [
      ['"machine" example.org login alice password secret-q1', '"machine" example.org login alice password [REDACTED]', 'secret-q1'],
      ['"machine"example.org "login"alice "password"secret-q2', '"machine"example.org "login"alice "password"[REDACTED]', 'secret-q2'],
      ['"default""password""secret-q3"', '"default""password"[REDACTED]', 'secret-q3'],
      ['ma\\chine example.org lo\\gin alice pass\\word secret-q4', 'ma\\chine example.org lo\\gin alice pass\\word [REDACTED]', 'secret-q4'],
      ['machine example.org login alice "pass\\word" secret-q5', 'machine example.org login alice "pass\\word" [REDACTED]', 'secret-q5'],
      ['machine example.org "user" alice "password"\n  secret-q6', 'machine example.org "user" alice "password"\n  [REDACTED]', 'secret-q6'],
      ['default "#comment"\npassword secret-c1', 'default "#comment"\npassword [REDACTED]', 'secret-c1'],
      ['machine example.org\nlogin alice\n"#comment" stay\npassword secret-c2', 'machine example.org\nlogin alice\n"#comment" stay\npassword [REDACTED]', 'secret-c2'],
      ['machine example.org\nlogin alice\n\\#comment stay\npassword secret-c3', 'machine example.org\nlogin alice\n\\#comment stay\npassword [REDACTED]', 'secret-c3'],
    ];
    for (const [raw, expected, secret] of quotedEscapedPairs) {
      const unfenced = redactReviewInputText(raw);
      expect(unfenced).not.toContain(secret);
      expect(unfenced).toBe(expected);

      const fenced = redactReviewInputText(`\`\`\`netrc\n${raw}\n\`\`\``);
      expect(fenced).not.toContain(secret);
      expect(fenced).toBe(`\`\`\`netrc\n${expected}\n\`\`\``);

      if (!raw.includes('\n')) {
        const inlineCode = redactReviewInputText(`See \`${raw}\` here.`);
        expect(inlineCode).not.toContain(secret);
        expect(inlineCode).toBe(`See \`${expected}\` here.`);
      }
    }

    // Prose and single-quoted keyword non-redaction negatives.
    expect(redactReviewInputText('Set your "password" to reset it.')).toBe('Set your "password" to reset it.');
    expect(redactReviewInputText('"password" field is required')).toBe('"password" field is required');
    expect(redactReviewInputText('The "machine" "password" check fails.')).toBe('The "machine" "password" check fails.');
    expect(redactReviewInputText("'password' stay-literal-single-quote")).toBe("'password' stay-literal-single-quote");
    expect(redactReviewInputText('Example ("`machine example.invalid login alice password SAMPLE`").')).toBe(
      'Example ("`machine example.invalid login alice password [REDACTED]`").',
    );
    expect(redactReviewInputText('foo\\(`machine example.invalid login alice password SAMPLE`\\)')).toBe(
      'foo\\(`machine example.invalid login alice password [REDACTED]`\\)',
    );

    const quotedPacketDoc = renderReviewInputDocument({
      pr: 3870,
      round: 1,
      head_sha: HEAD,
      closed_issues: [3861],
      issue_reads: [
        {
          status: 'observed',
          issue: 3861,
          title: 'Quoted netrc check',
          body: [
            '## Goal',
            'Example: `machine example.org login alice "password" "credential-sentinel-issue"`',
            'Set your "password" safely.',
          ].join('\n'),
        },
      ],
      pr_body: {
        status: 'observed',
        text: [
          '```netrc',
          'ma\\chine example.org',
          'lo\\gin alice',
          'pass\\word credential-sentinel-pr',
          '```',
          '"password" field is required',
        ].join('\n'),
      },
      comments: { truncated: false, comments: [] },
      required_check: { status: 'success', completed_at: '2026-12-03T10:10:00Z', contexts: [] },
    });
    expect(quotedPacketDoc).not.toContain('credential-sentinel-issue');
    expect(quotedPacketDoc).not.toContain('credential-sentinel-pr');
    expect(quotedPacketDoc).toContain('Example: `machine example.org login alice "password" [REDACTED]`');
    expect(quotedPacketDoc).toContain('Set your "password" safely.');
    expect(quotedPacketDoc).toContain('pass\\word [REDACTED]');
    expect(quotedPacketDoc).toContain('"password" field is required');

    // PRRT_kwDORrcbFc6_Z3Kd: apostrophe is an ordinary char (only " quotes tokens in _netrclex).
    const apostropheCases: Array<readonly [string, string, string, readonly string[]]> = [
      [
        'machine apostrophe pair',
        "machine 'ex'host\nlogin alice\npassword pw-m-q1",
        "machine 'ex'host\nlogin alice\npassword [REDACTED]",
        ['pw-m-q1'],
      ],
      [
        'machine unmatched apostrophe',
        "machine 'ex\nlogin alice\npassword pw-m-q2",
        "machine 'ex\nlogin alice\npassword [REDACTED]",
        ['pw-m-q2'],
      ],
      [
        'login apostrophe suffix and account apostrophe',
        "machine ex\nlogin 'alice'work\naccount 'acct'1\npassword pw-l-q1",
        "machine ex\nlogin 'alice'work\naccount 'acct'1\npassword [REDACTED]",
        ['pw-l-q1'],
      ],
      [
        'login unmatched apostrophe and escaped apostrophe kept intact',
        "machine ex\nlogin 'alice\naccount 'acct\npassword pw-l-q2\nlogin 'abc\\'secret'\npassword pw-l-esc",
        "machine ex\nlogin 'alice\naccount 'acct\npassword [REDACTED]\nlogin 'abc\\'secret'\npassword [REDACTED]",
        ['pw-l-q2', 'pw-l-esc'],
      ],
      [
        'password apostrophe prefix followed by sentinel',
        "machine ex\nlogin alice\npassword 'prefix'SYNTHETIC_SENTINEL",
        'machine ex\nlogin alice\npassword [REDACTED]',
        ['SYNTHETIC_SENTINEL'],
      ],
      [
        'password with escaped apostrophe redacted as one unquoted token',
        "machine ex\nlogin alice\npassword 'abc\\'secret'",
        'machine ex\nlogin alice\npassword [REDACTED]',
        ['secret'],
      ],
    ];
    for (const [label, raw, expected, secrets] of apostropheCases) {
      const unfenced = redactReviewInputText(raw);
      for (const s of secrets) expect(unfenced, `${label} unfenced`).not.toContain(s);
      expect(unfenced, `${label} unfenced`).toBe(expected);

      const fenced = redactReviewInputText(`\`\`\`netrc\n${raw}\n\`\`\``);
      for (const s of secrets) expect(fenced, `${label} fenced`).not.toContain(s);
      expect(fenced, `${label} fenced`).toBe(`\`\`\`netrc\n${expected}\n\`\`\``);

      const bq = raw.split('\n').map(l => `> ${l}`).join('\n');
      const bqExpected = expected.split('\n').map(l => `> ${l}`).join('\n');
      const blockquoted = redactReviewInputText(bq);
      for (const s of secrets) expect(blockquoted, `${label} blockquoted`).not.toContain(s);
      expect(blockquoted, `${label} blockquoted`).toBe(bqExpected);

      if (!raw.includes('\n')) {
        const inlineOut = redactReviewInputText(`See \`${raw}\` here.`);
        for (const s of secrets) expect(inlineOut, `${label} inline`).not.toContain(s);
        expect(inlineOut, `${label} inline`).toBe(`See \`${expected}\` here.`);
      }
    }
    expect(
      redactReviewInputText("`machine ex login 'alice'work password 'prefix'SYNTHETIC_SENTINEL`"),
    ).toBe("`machine ex login 'alice'work password [REDACTED]`");
    expect(
      redactReviewInputText("Example ('`machine example.invalid login alice password SAMPLE`')"),
    ).toBe("Example ('`machine example.invalid login alice password [REDACTED]`')");
    // Apostrophe prose negatives keep `'abc\'secret'` and prose `'...'` intact.
    for (const literal of [
      "machine ex\nlogin alice\n'password' 'abc\\'secret'",
      "Set your 'password' to 'abc\\'secret'.",
      "'machine' ex login alice password stays",
      "'password' 'abc\\'secret'",
    ]) {
      expect(redactReviewInputText(literal)).toBe(literal);
    }

    // PRRT_kwDORrcbFc6_Z3Kg: consecutive default tokens, lazy continuations, and Markdown lists.
    for (const [label, raw, expected] of [
      ['inline consecutive default', 'default default password sec-def1', 'default default password [REDACTED]'],
      ['multiline consecutive default', 'default\ndefault\npassword sec-def2', 'default\ndefault\npassword [REDACTED]'],
      ['blank line before second default', 'default\n\ndefault password sec-def3', 'default\n\ndefault password [REDACTED]'],
      ['in-stanza default resets blank flag', 'machine ex\n\ndefault password sec-def4', 'machine ex\n\ndefault password [REDACTED]'],
      ['adjacent quoted consecutive default', '"default""default""password""sec-def5"', '"default""default""password"[REDACTED]'],
      ['blockquoted consecutive default', '> default default password sec-def6', '> default default password [REDACTED]'],
      ['fenced consecutive default', '```netrc\ndefault default password sec-def7\n```', '```netrc\ndefault default password [REDACTED]\n```'],
      ['lazy continuation depth 1 -> 0', '> default\npassword\nSECRET_LAZY_1', '> default\npassword\n[REDACTED]'],
      ['lazy continuation depth 2 -> 1', '> > default\n> password\n> SECRET_LAZY_2', '> > default\n> password\n> [REDACTED]'],
      ['lazy continuation depth 2 -> 0', '> > default\npassword\nSECRET_LAZY_3', '> > default\npassword\n[REDACTED]'],
      ['lazy multiline double-quoted password', '> machine ex.invalid\n> login alice\n> password "lazy-line1\nlazy-line2"', '> machine ex.invalid\n> login alice\n> password [REDACTED]'],
      ['lazy backslash-escaped newline password', '> machine ex.invalid\n> login alice\n> password lazy-esc1\\\nlazy-esc2', '> machine ex.invalid\n> login alice\n> password [REDACTED]'],
      ['lazy continuation redacts password before prose', '> default\npassword LAZY_REDACT is required', '> default\npassword [REDACTED] is required'],
      ['blank line stops lazy continuation', '> default\n\npassword stays-literal is required', '> default\n\npassword stays-literal is required'],
      ['quoted blank line stops lazy continuation', '> default\n>\npassword stays-quoted-blank is required', '> default\n>\npassword stays-quoted-blank is required'],
      ['list bullet -', '- default\n  password\n  LIST_SEC_1', '- default\n  password\n  [REDACTED]'],
      ['list bullet +', '+ default\n  password\n  LIST_SEC_2', '+ default\n  password\n  [REDACTED]'],
      ['list bullet *', '* default\n  password\n  LIST_SEC_3', '* default\n  password\n  [REDACTED]'],
      ['ordered list 1.', '1. default\n   password\n   LIST_SEC_4', '1. default\n   password\n   [REDACTED]'],
      ['ordered list 1)', '1) default\n   password\n   LIST_SEC_5', '1) default\n   password\n   [REDACTED]'],
      ['blockquote then list > -', '> - default\n>   password\n>   LIST_SEC_6', '> - default\n>   password\n>   [REDACTED]'],
      ['list then blockquote - >', '- > default\n  > password\n  > LIST_SEC_7', '- > default\n  > password\n  > [REDACTED]'],
      ['nested list - -', '- - default\n    password\n    LIST_SEC_8', '- - default\n    password\n    [REDACTED]'],
      ['list fenced code block', '- ```netrc\n  machine ex\n  login alice\n  password LIST_FENCE_SEC\n  ```', '- ```netrc\n  machine ex\n  login alice\n  password [REDACTED]\n  ```'],
      ['list blockquote fenced code block', '- > ```netrc\n  > machine ex\n  > login alice\n  > password LIST_BQ_FENCE_SEC\n  > ```', '- > ```netrc\n  > machine ex\n  > login alice\n  > password [REDACTED]\n  > ```'],
      ['list prose stays intact (-)', '- password field is required', '- password field is required'],
      ['list prose stays intact (1.)', '1. "password" field is required', '1. "password" field is required'],
    ] as const) {
      expect(redactReviewInputText(raw), label).toBe(expected);
    }

    const r2ConfinedPacketDoc = renderReviewInputDocument({
      pr: 3870,
      round: 2,
      head_sha: HEAD,
      closed_issues: [3861],
      issue_reads: [
        {
          status: 'observed',
          issue: 3861,
          title: 'Apostrophe and list/lazy netrc redaction',
          body: [
            '## Goal',
            "- machine ex.invalid login 'alice'work password 'prefix'ISSUE_APOS_SEC",
            '- > default',
            '  > password',
            '  > ISSUE_LIST_BQ_SEC',
            "Set your 'password' to 'abc\\'secret'.",
          ].join('\n'),
        },
      ],
      pr_body: {
        status: 'observed',
        text: [
          '> > default',
          'password',
          'PR_LAZY_SEC',
          'default default password PR_CONSEC_DEFAULT_SEC',
          '- password field is required',
        ].join('\n'),
      },
      comments: { truncated: false, comments: [] },
      required_check: { status: 'success', completed_at: '2026-12-03T10:10:00Z', contexts: [] },
    });
    for (const s of ['ISSUE_APOS_SEC', 'ISSUE_LIST_BQ_SEC', 'PR_LAZY_SEC', 'PR_CONSEC_DEFAULT_SEC']) {
      expect(r2ConfinedPacketDoc).not.toContain(s);
    }
    expect(r2ConfinedPacketDoc).toContain("login 'alice'work password [REDACTED]");
    expect(r2ConfinedPacketDoc).toContain("Set your 'password' to 'abc\\'secret'.");
    expect(r2ConfinedPacketDoc).toContain('- password field is required');

    // PRRT_kwDORrcbFc6_awnb: preserve multiline double-quoted passwords across same-depth blank lines while stopping lazy cutoffs.
    for (const [label, raw, expected, secrets] of [
      [
        'unfenced blank line inside multiline double-quoted password',
        'machine example.invalid\nlogin alice\npassword "synthetic-first\n\nsynthetic-tail"',
        'machine example.invalid\nlogin alice\npassword [REDACTED]',
        ['synthetic-first', 'synthetic-tail'],
      ],
      [
        'unfenced double blank line inside multiline double-quoted password',
        'machine example.invalid\nlogin alice\npassword "synthetic-first\n\n\nsynthetic-tail"',
        'machine example.invalid\nlogin alice\npassword [REDACTED]',
        ['synthetic-first', 'synthetic-tail'],
      ],
      [
        'post-blank stanza blank line inside multiline double-quoted password',
        'machine ex\nlogin alice\n\npassword "synthetic-first\n\nsynthetic-tail"',
        'machine ex\nlogin alice\n\npassword [REDACTED]',
        ['synthetic-first', 'synthetic-tail'],
      ],
      [
        'explicit blockquote blank line inside multiline double-quoted password',
        '> machine example.invalid\n> login alice\n> password "synthetic-first\n> \n> synthetic-tail"',
        '> machine example.invalid\n> login alice\n> password [REDACTED]',
        ['synthetic-first', 'synthetic-tail'],
      ],
      [
        'list-blockquote blank line inside multiline double-quoted password',
        '- > machine example.invalid\n  > login alice\n  > password "synthetic-first\n  > \n  > synthetic-tail"',
        '- > machine example.invalid\n  > login alice\n  > password [REDACTED]',
        ['synthetic-first', 'synthetic-tail'],
      ],
      [
        'cutoff negative: unquoted blank line exits blockquote unclosed quote',
        '> machine example.invalid\n> login alice\n> password "unclosed\n\nlater "prose" stays intact',
        '> machine example.invalid\n> login alice\n> password [REDACTED]\n\nlater "prose" stays intact',
        ['unclosed'],
      ],
      [
        'cutoff negative: explicit empty blockquote line stops lazy transition to later prose quote',
        '> machine example.invalid\n> login alice\n> password "unclosed\n> \nlater "prose" stays intact',
        '> machine example.invalid\n> login alice\n> password [REDACTED]\n> \nlater "prose" stays intact',
        ['unclosed'],
      ],
      [
        'cutoff negative: lazy continuation line terminated by blank line',
        '> machine example.invalid\n> login alice\n> password "unclosed\nlazy-line\n\nlater "prose" stays intact',
        '> machine example.invalid\n> login alice\n> password [REDACTED]\nlazy-line\n\nlater "prose" stays intact',
        ['unclosed'],
      ],
      [
        'soundness after lazy cutoff: non-lazy depth 0 memo stays unpoisoned',
        '> machine ex\n> login a\n> password "unclosed\nlazy\n\nmachine ex2\nlogin b\npassword "first\n\ntail"',
        '> machine ex\n> login a\n> password [REDACTED]\nlazy\n\nmachine ex2\nlogin b\npassword [REDACTED]',
        ['unclosed', 'first', 'tail'],
      ],
    ] as const) {
      const actual = redactReviewInputText(raw);
      for (const secret of secrets) expect(actual, label).not.toContain(secret);
      expect(actual, label).toBe(expected);
    }

    const r3SameDepthBlankPacketDoc = renderReviewInputDocument({
      pr: 3870,
      round: 1,
      head_sha: HEAD,
      closed_issues: [3861],
      issue_reads: [
        {
          status: 'observed',
          issue: 3861,
          title: 'Same-depth blank line in double-quoted password',
          body: [
            '## Goal',
            '> machine ex.invalid',
            '> login alice',
            '> password "unclosed-issue',
            'lazy-line',
            '',
            'machine ex2.invalid',
            'login bob',
            'password "issue-first',
            '',
            'issue-tail"',
            '',
            'later "issue-prose" stays intact',
          ].join('\n'),
        },
      ],
      pr_body: {
        status: 'observed',
        text: [
          '> machine pr.invalid',
          '> login carol',
          '> password "pr-first',
          '> ',
          '> pr-tail"',
          '',
          '> machine pr2.invalid',
          '> login dave',
          '> password "pr-unclosed',
          '> ',
          'later "pr-prose" stays intact',
        ].join('\n'),
      },
      comments: { truncated: false, comments: [] },
      required_check: { status: 'success', completed_at: '2026-12-03T10:10:00Z', contexts: [] },
    });
    for (const s of ['unclosed-issue', 'issue-first', 'issue-tail', 'pr-first', 'pr-tail', 'pr-unclosed']) {
      expect(r3SameDepthBlankPacketDoc).not.toContain(s);
    }
    expect(r3SameDepthBlankPacketDoc).toContain('later "issue-prose" stays intact');
    expect(r3SameDepthBlankPacketDoc).toContain('later "pr-prose" stays intact');

    // PRRT_kwDORrcbFc6_bZtM (F1): standalone multiline/wrapped, lazy inline spans, headings, post-stanza inline spans, and nested md fences.
    for (const [label, raw, expected, secrets] of [
      [
        'standalone multiline double-quoted password (unfenced)',
        'password "sample-first\n\nsample-tail"',
        'password [REDACTED]',
        ['sample-first', 'sample-tail'],
      ],
      [
        'standalone multiline double-quoted password (netrc fence)',
        '```netrc\npassword "sample-first\n\nsample-tail"\n```',
        '```netrc\npassword [REDACTED]\n```',
        ['sample-first', 'sample-tail'],
      ],
      [
        'standalone multiline double-quoted password (blockquote)',
        '> password "sample-first\n> \n> sample-tail"',
        '> password [REDACTED]',
        ['sample-first', 'sample-tail'],
      ],
      [
        'standalone wrapped password with comment (netrc fence)',
        '```netrc\npassword\n# comment\n  "wrapped-head\n  wrapped-tail"\n```',
        '```netrc\npassword\n# comment\n  [REDACTED]\n```',
        ['wrapped-head', 'wrapped-tail'],
      ],
      [
        'standalone wrapped password across blank line (bare fence)',
        '```\npassword\n\n  wrapped-bare-secret\n```',
        '```\npassword\n\n  [REDACTED]\n```',
        ['wrapped-bare-secret'],
      ],
      [
        'standalone wrapped password across blank line (txt fence)',
        '```txt\npassword\n\n  wrapped-txt-secret\n```',
        '```txt\npassword\n\n  [REDACTED]\n```',
        ['wrapped-txt-secret'],
      ],
      [
        'standalone wrapped password (markdown, no blank line)',
        'password\n  wrapped-solo-secret',
        'password\n  [REDACTED]',
        ['wrapped-solo-secret'],
      ],
      [
        'standalone wrapped password across blockquote lazy continuation',
        '> password\nlazy-wrapped-secret',
        '> password\n[REDACTED]',
        ['lazy-wrapped-secret'],
      ],
      [
        'standalone bare fence >SAMPLE preserved',
        '```\npassword\n>SAMPLE\n```',
        '```\npassword\n[REDACTED]\n```',
        ['SAMPLE'],
      ],
      [
        'standalone markdown blank line stops lookahead negative',
        'password\n\nprose-word',
        'password\n\nprose-word',
        [],
      ],
      [
        'standalone structural negatives stay intact',
        'password\n## Heading\nstays-1\n\npassword\n- bullet\nstays-2\n\npassword\n---\n\npassword\nTitle\n===\n\npassword\nThis is a sentence.',
        'password\n## Heading\nstays-1\n\npassword\n- bullet\nstays-2\n\npassword\n---\n\npassword\nTitle\n===\n\npassword\nThis is a sentence.',
        [],
      ],
      [
        'standalone followed by keyword login resumes lexing',
        'password\nlogin alice\npassword real-after-login',
        'password\nlogin alice\npassword [REDACTED]',
        ['real-after-login'],
      ],
      [
        'lazy blockquoted inline code span',
        '> `machine example.invalid login demo\npassword "sample-tail"`',
        '> `machine example.invalid login demo\npassword [REDACTED]`',
        ['sample-tail'],
      ],
      [
        'list-blockquoted lazy inline code span',
        '- > `machine example.invalid login demo\n  > password "sample-tail"`',
        '- > `machine example.invalid login demo\n  > password [REDACTED]`',
        ['sample-tail'],
      ],
      [
        'unclosed lazy inline code span stops at blank line',
        '> `machine ex login demo\n\nplain password "keep-literal" is prose',
        '> `machine ex login demo\n\nplain password "keep-literal" is prose',
        [],
      ],
      [
        'inline code span inside ATX heading',
        '## Config `machine example.invalid login alice password heading-sec` note',
        '## Config `machine example.invalid login alice password [REDACTED]` note',
        ['heading-sec'],
      ],
      [
        'inline code span after hash issue token in prose',
        'See #123 `machine example.invalid login alice password prose-hash-sec` end',
        'See #123 `machine example.invalid login alice password [REDACTED]` end',
        ['prose-hash-sec'],
      ],
      [
        'inline password code span immediately after active stanza',
        'machine example.invalid\nlogin demo\n`password "sample-tail"`',
        'machine example.invalid\nlogin demo\n`password [REDACTED]`',
        ['sample-tail'],
      ],
      [
        'inline password code span after blank line in active stanza',
        'machine example.invalid\nlogin demo\n\nCheck `password "sample-tail"` now.',
        'machine example.invalid\nlogin demo\n\nCheck `password [REDACTED]` now.',
        ['sample-tail'],
      ],
      [
        'quoted stanza inside bare fence',
        '```\n> machine example.invalid\n> login demo\n> password\n>   "sample-tail"\n```',
        '```\n> machine example.invalid\n> login demo\n> password\n>   [REDACTED]\n```',
        ['sample-tail'],
      ],
      [
        'nested blockquote inside markdown fence',
        '> ```markdown\n> > machine example.invalid\n> > login demo\n> > password md-bq-sec\n> ```',
        '> ```markdown\n> > machine example.invalid\n> > login demo\n> > password [REDACTED]\n> ```',
        ['md-bq-sec'],
      ],
      [
        'nested netrc fence inside markdown fence with >SAMPLE',
        '````markdown\n```netrc\npassword\n>SAMPLE\n```\n````',
        '````markdown\n```netrc\npassword\n[REDACTED]\n```\n````',
        ['SAMPLE'],
      ],
    ] as const) {
      const actual = redactReviewInputText(raw);
      for (const secret of secrets) expect(actual, label).not.toContain(secret);
      expect(actual, label).toBe(expected);
    }

    // 10-deep nested markdown fences hit MAX_NETRC_MARKDOWN_FENCE_DEPTH safely without runaway recursion.
    const buildDeepFenceDoc = (depth: number) => {
      const open = Array.from({ length: depth }, (_, idx) => `${'`'.repeat(depth + 4 - idx)}md`).join('\n');
      const close = Array.from({ length: depth }, (_, idx) => `${'`'.repeat(5 + idx)}`).join('\n');
      return `${open}\nmachine deep.invalid\nlogin alice\npassword deep-sec\n${close}`;
    };
    const deepFenceDoc = buildDeepFenceDoc(10);
    const deepFenceOut = redactReviewInputText(deepFenceDoc);
    expect(deepFenceOut).not.toContain('deep-sec');
    expect(deepFenceOut).toContain('password [REDACTED]');
    // Nested fence byte length grows quadratically with depth, so depth 50 vs 100 is a ~3.5x input-size pair.
    const smallDeepFenceDoc = buildDeepFenceDoc(50);
    const largeDeepFenceDoc = buildDeepFenceDoc(100);
    assertLinearRedactionScaling(
      'netrc-deep-nested-fence [redactReviewInputText]',
      () => { redactReviewInputText(smallDeepFenceDoc); },
      () => { redactReviewInputText(largeDeepFenceDoc); },
    );

    const f1PacketDoc = renderReviewInputDocument({
      pr: 3871,
      round: 2,
      head_sha: HEAD,
      closed_issues: [3861],
      issue_reads: [
        {
          status: 'observed',
          issue: 3861,
          title: 'F1 boundary packet render',
          body: [
            '## Goal',
            '### Auth `machine issue.invalid login alice password ISSUE_HEADING_SEC`',
            '> `machine issue2.invalid login bob',
            'password "ISSUE_LAZY_INLINE_SEC"`',
            '```',
            '> default',
            '> password',
            '>   ISSUE_BARE_FENCE_SEC',
            '```',
          ].join('\n'),
        },
      ],
      pr_body: {
        status: 'observed',
        text: [
          'machine pr.invalid',
          'login demo',
          '`password "PR_AFTER_STANZA_SEC"`',
          '',
          'password "PR_SOLO_FIRST',
          '',
          'PR_SOLO_TAIL"',
          '',
          'password',
          '',
          'prose-word',
        ].join('\n'),
      },
      comments: { truncated: false, comments: [] },
      required_check: { status: 'success', completed_at: '2026-12-03T10:10:00Z', contexts: [] },
    });
    for (const s of ['ISSUE_HEADING_SEC', 'ISSUE_LAZY_INLINE_SEC', 'ISSUE_BARE_FENCE_SEC', 'PR_AFTER_STANZA_SEC', 'PR_SOLO_FIRST', 'PR_SOLO_TAIL']) {
      expect(f1PacketDoc).not.toContain(s);
    }
    expect(f1PacketDoc).toContain('prose-word');

    // Stress tests proving linear scaling on adversarial Markdown / `.netrc` payloads.
    const smallTildeInput = '~~~foo\n'.repeat(125);
    const tildeInput = '~~~foo\n'.repeat(500);
    expect(redactReviewInputText(tildeInput)).toBe(tildeInput);
    assertLinearRedactionScaling(
      'netrc-tilde-lines [redactReviewInputText]',
      () => { redactReviewInputText(smallTildeInput); },
      () => { redactReviewInputText(tildeInput); },
    );

    const buildUnfenced500Input = (n: number) => `machine ex.invalid\nlogin alice\npassword "unclosed-line\n${'login alice\npassword secret-pw\n'.repeat(n)}plain end\n`;
    const smallUnfenced500Input = buildUnfenced500Input(125);
    const unfenced500Input = buildUnfenced500Input(500);
    const unfenced500Out = redactReviewInputText(unfenced500Input);
    expect(unfenced500Out).not.toContain('unclosed-line');
    expect(unfenced500Out).not.toContain('secret-pw');
    expect(unfenced500Out).toContain('plain end\n');
    assertLinearRedactionScaling(
      'netrc-unfenced-repeated-passwords [redactReviewInputText]',
      () => { redactReviewInputText(smallUnfenced500Input); },
      () => { redactReviewInputText(unfenced500Input); },
    );

    // Triangular quote staircases grow quadratically in byte length, so n/2 vs n is a ~4x input-size pair.
    const buildStaircaseQuotes = (n: number) => `${Array.from({ length: n }, (_, d) => `${'> '.repeat(d + 1)}~~~tag\n`).join('')}plain end\n`;
    const smallStaircaseQuotes = buildStaircaseQuotes(100);
    const staircaseQuotes = buildStaircaseQuotes(200);
    expect(redactReviewInputText(staircaseQuotes)).toBe(staircaseQuotes);
    assertLinearRedactionScaling(
      'netrc-staircase-quotes [redactReviewInputText]',
      () => { redactReviewInputText(smallStaircaseQuotes); },
      () => { redactReviewInputText(staircaseQuotes); },
    );

    const buildBqUnclosed = (n: number) => '> machine ex.invalid\n> login alice\n> password "unclosed-bq\nplain\n\n'.repeat(n);
    const smallBqUnclosed = buildBqUnclosed(62);
    const bqUnclosed = buildBqUnclosed(250);
    const bqUnclosedOut = redactReviewInputText(bqUnclosed);
    expect(bqUnclosedOut).not.toContain('unclosed-bq');
    assertLinearRedactionScaling(
      'netrc-bq-unclosed [redactReviewInputText]',
      () => { redactReviewInputText(smallBqUnclosed); },
      () => { redactReviewInputText(bqUnclosed); },
    );

    const buildToggledInput = (n: number) => `> > machine ex.invalid\n> > password "unclosed-d2\n${'> depth1 line\nplain line\n> > depth2 line\n'.repeat(n)}\n\n> password secret-after-toggled\n`;
    const smallToggledInput = buildToggledInput(50);
    const toggledInput = buildToggledInput(200);
    const toggledOut = redactReviewInputText(toggledInput);
    expect(toggledOut).not.toContain('unclosed-d2');
    expect(toggledOut).not.toContain('secret-after-toggled');
    assertLinearRedactionScaling(
      'netrc-toggled-bq [redactReviewInputText]',
      () => { redactReviewInputText(smallToggledInput); },
      () => { redactReviewInputText(toggledInput); },
    );

    const buildDescendingLazyChain = (n: number) => `${'> '.repeat(n)}password "u0\n${Array.from({ length: n - 1 }, (_, idx) => `${'> '.repeat(n - 1 - idx)}continuation\n`).join('')}plain\n`;
    const smallDescendingLazyChain = buildDescendingLazyChain(75);
    const descendingLazyChain = buildDescendingLazyChain(150);
    const descendingOut = redactReviewInputText(descendingLazyChain);
    expect(descendingOut).not.toContain('u0');
    expect(descendingOut).toContain('plain\n');
    assertLinearRedactionScaling(
      'netrc-descending-lazy-chain [redactReviewInputText]',
      () => { redactReviewInputText(smallDescendingLazyChain); },
      () => { redactReviewInputText(descendingLazyChain); },
    );

    const packetDoc = renderReviewInputDocument({
      pr: 44,
      round: 1,
      head_sha: HEAD,
      closed_issues: [104],
      issue_reads: [
        {
          status: 'observed',
          issue: 104,
          title: 'Sibling packet redaction',
          body: [
            '## Goal',
            '> ```netrc',
            '> machine issue.test',
            '> login ci',
            '> password #issue-hash-secret',
            '> ```',
            '> machine issue-esc.test',
            '> login ci',
            '> password issue-esc-part1\\',
            '> issue-esc-part2',
          ].join('\n'),
        },
      ],
      pr_body: {
        status: 'observed',
        text: [
          '````markdown',
          'machine pr.test',
          'login bot',
          'password "pr-part1',
          '```',
          'pr-part2"',
          '````',
          '',
          'machine pr-adj.test',
          'login alice',
          '',
          'password "pr-adj-secret"login bob',
        ].join('\n'),
      },
      comments: { truncated: false, comments: [] },
      required_check: { status: 'success', completed_at: '2026-12-03T10:10:00Z', contexts: [] },
    });
    for (const secret of ['issue-hash-secret', 'issue-esc-part1', 'issue-esc-part2', 'pr-part1', 'pr-part2', 'pr-adj-secret']) {
      expect(packetDoc).not.toContain(secret);
    }
    expect(packetDoc).toContain('> password [REDACTED]\n> ```');
    expect(packetDoc).toContain('password [REDACTED]login bob');

    const buildAdversarialBody = (n: number) => [
      `## ${'*a **b *c **d '.repeat(n)}`,
      '',
      '## **Goal**',
      'Formatted goal body.',
      '',
      '## [Do](https://example.test)',
      '- Do item.',
      '',
      '## Acceptance ##',
      '- Fast extraction item.',
    ].join('\n');
    const smallAdversarialBody = buildAdversarialBody(1100);
    const adversarialBody = buildAdversarialBody(4400);
    const sections = extractIssueReviewSections(adversarialBody);
    expect(sections.Goal).toBe('Formatted goal body.');
    expect(sections.Do).toBe('- Do item.');
    expect(sections.Acceptance).toBe('- Fast extraction item.');
    assertLinearRedactionScaling(
      'emphasis-heading [extractIssueReviewSections]',
      () => { extractIssueReviewSections(smallAdversarialBody); },
      () => { extractIssueReviewSections(adversarialBody); },
    );

    // PRRT_kwDORrcbFc6_bZtg (F5): deeply nested block containers and 2000-line staircases scale linearly and keep sections verbatim.
    const heavyIssueBody = (prefix: string) => [
      prefix,
      '',
      '## Goal',
      'Exact goal text.',
      '',
      '## Do',
      '- Exact do text.',
      '',
      '## Acceptance',
      '- Exact acceptance text.',
      '',
      '## Out of scope',
      '- Exact out of scope text.',
    ].join('\n');
    const staircase = (levels: number) => Array.from({ length: levels }, (_, idx) => `${'  '.repeat(idx)}- s${idx}`).join('\n');
    const quoteListStaircase = (levels: number) => Array.from({ length: levels }, (_, idx) => `${'  '.repeat(idx)}> - s${idx}`).join('\n');
    for (const [label, smallPrefix, largePrefix] of [
      ['nested list markers (- )', '- '.repeat(2000), '- '.repeat(8000)],
      ['nested blockquotes (> )', '> '.repeat(2000), '> '.repeat(8000)],
      ['indented staircase (- s)', staircase(100), staircase(200)],
      ['quote-list staircase (> - s)', quoteListStaircase(100), quoteListStaircase(200)],
      ['alternating nested list (- a\\n  - b)', '- a\n  - b\n'.repeat(250), '- a\n  - b\n'.repeat(1000)],
    ] as const) {
      const smallBody = heavyIssueBody(smallPrefix);
      const largeBody = heavyIssueBody(largePrefix);
      assertLinearRedactionScaling(
        `${label} [extractIssueReviewSections]`,
        () => { extractIssueReviewSections(smallBody); },
        () => { extractIssueReviewSections(largeBody); },
      );
      const heavySections = extractIssueReviewSections(largeBody);
      expect(heavySections.Goal, label).toBe('Exact goal text.');
      expect(heavySections.Do, label).toBe('- Exact do text.');
      expect(heavySections.Acceptance, label).toBe('- Exact acceptance text.');
      expect(heavySections['Out of scope'], label).toBe('- Exact out of scope text.');
    }

    const nestedHeadingsOnly = [
      '> ## Acceptance',
      '> Fake quoted acceptance.',
      '',
      '> > ## Acceptance',
      '> > Fake doubly quoted acceptance.',
      '',
      '- ## Acceptance',
      '  Fake list acceptance.',
      '',
      '    ## Acceptance',
      '    Fake 4-space indented acceptance.',
      '',
      '```markdown',
      '## Acceptance',
      'Fake fenced acceptance.',
      '```',
      '',
      '   ## Goal',
      'Top-level 3-space ATX goal.',
      '',
      'Do',
      '---',
      '- Top-level Setext do.',
    ].join('\n');
    const nestedSections = extractIssueReviewSections(nestedHeadingsOnly);
    expect(nestedSections.Goal).toBe('Top-level 3-space ATX goal.');
    expect(nestedSections.Do).toBe('- Top-level Setext do.');
    expect(nestedSections.Acceptance).toBeNull();

    // Flattening nested list continuations must never fabricate top-level Setext headings or flush sections early.
    const noFalseSetextFlush = [
      '## Goal',
      'Goal start.',
      '',
      '- a',
      '  - b',
      '  ## Fake',
      '---',
      'After nested fake heading.',
      '',
      '  - a',
      '---',
      'Goal end.',
      '',
      '## Acceptance',
      '- Real acceptance.',
    ].join('\n');
    const flushChecked = extractIssueReviewSections(noFalseSetextFlush);
    expect(flushChecked.Goal).toBe([
      'Goal start.',
      '',
      '- a',
      '  - b',
      '  ## Fake',
      '---',
      'After nested fake heading.',
      '',
      '  - a',
      '---',
      'Goal end.',
    ].join('\n'));
    expect(flushChecked.Acceptance).toBe('- Real acceptance.');

    // PRRT_kwDORrcbFc6_dUjP: nested markdown->netrc, direct netrc, inline code blockquoted stanzas, and continuation '>' preservation.
    const nestedMdNetrc = [
      '````markdown',
      '```netrc',
      '> machine example.invalid login demo',
      '> password "sample_head',
      '>',
      '> sample_tail"',
      '```',
      '````',
    ].join('\n');
    const redactedNestedMdNetrc = redactReviewInputText(nestedMdNetrc);
    expect(redactedNestedMdNetrc).not.toContain('sample_head');
    expect(redactedNestedMdNetrc).not.toContain('sample_tail');
    expect(redactedNestedMdNetrc).toContain('> password [REDACTED]');

    const directNetrcBq = [
      '```netrc',
      '> machine example.invalid login demo',
      '> password "direct_head',
      '>',
      '> direct_tail"',
      '```',
    ].join('\n');
    const redactedDirectNetrcBq = redactReviewInputText(directNetrcBq);
    expect(redactedDirectNetrcBq).not.toContain('direct_head');
    expect(redactedDirectNetrcBq).not.toContain('direct_tail');
    expect(redactedDirectNetrcBq).toContain('> password [REDACTED]');

    const inlineBq = '`> machine inline.invalid login demo password inline_bq_secret`';
    const redactedInlineBq = redactReviewInputText(inlineBq);
    expect(redactedInlineBq).toBe('`> machine inline.invalid login demo password [REDACTED]`');

    const literalGtContinuations = [
      '```netrc',
      'machine lit1.invalid',
      'password',
      '>SAMPLE_LIT1',
      '',
      '> machine lit2.invalid',
      '> password',
      '> >SAMPLE_LIT2',
      '',
      'machine lit3.invalid',
      'password "prefix',
      '> synthetic-sentinel"',
      '```',
      '',
      'password',
      '>SAMPLE_OUTER',
      '',
      '> password',
      '> >SAMPLE_OUTER2',
    ].join('\n');
    const redactedLiteralGt = redactReviewInputText(literalGtContinuations);
    for (const secret of ['SAMPLE_LIT1', 'SAMPLE_LIT2', 'synthetic-sentinel', 'SAMPLE_OUTER', 'SAMPLE_OUTER2']) {
      expect(redactedLiteralGt).not.toContain(secret);
    }
    expect(redactedLiteralGt).toContain('password\n[REDACTED]');
    expect(redactedLiteralGt).toContain('> password\n> [REDACTED]');
    expect(redactedLiteralGt).toContain('password [REDACTED]');

    const nestedNetrcDoc = renderReviewInputDocument({
      pr: 45,
      round: 1,
      head_sha: HEAD,
      closed_issues: [105],
      issue_reads: [
        {
          status: 'observed',
          issue: 105,
          title: 'HTML comment terminator and nested markdown->netrc',
          body: [
            '<!--',
            'template directions',
            '    -->',
            '',
            '## Goal',
            'Issue goal after template comment.',
            '',
            '## Do',
            '- First do.',
            '',
            '## Acceptance',
            '- Pass check.',
            '',
            '## Out of scope',
            '- Out item.',
          ].join('\n'),
        },
      ],
      pr_body: { status: 'observed', text: nestedMdNetrc },
      comments: { truncated: false, comments: [] },
      required_check: { status: 'success', completed_at: '2026-12-03T10:15:00Z', contexts: [] },
    });
    expect(nestedNetrcDoc).not.toContain('sample_head');
    expect(nestedNetrcDoc).not.toContain('sample_tail');
    expect(nestedNetrcDoc).toContain('> password [REDACTED]');
    expect(nestedNetrcDoc).toContain('Issue goal after template comment.');
    expect(nestedNetrcDoc).toContain('- Pass check.');

    // PRRT_kwDORrcbFc6_dUjU: indented HTML block terminators stay intact across 4-space HTML types and deep comment lists.
    for (const htmlOpenClose of [
      ['<!--', 'template directions', '    -->'],
      ['<!--', '- note', '    - note -->'],
      ['<pre>', 'indented pre body', '    </pre>'],
      ['<?xml', 'processing instruction', '    ?>'],
      ['<![CDATA[', 'cdata body', '    ]]>'],
      ['<!DOCTYPE html', 'doctype declaration', '    >'],
    ] as const) {
      const htmlIssueBody = [
        ...htmlOpenClose,
        '',
        '## Goal',
        'Goal intact.',
        '',
        '## Do',
        '- Do intact.',
        '',
        '## Acceptance',
        '- Acceptance intact.',
        '',
        '## Out of scope',
        '- Scope intact.',
      ].join('\n');
      const extracted = extractIssueReviewSections(htmlIssueBody);
      expect(extracted.Goal, htmlOpenClose.join(' | ')).toBe('Goal intact.');
      expect(extracted.Do, htmlOpenClose.join(' | ')).toBe('- Do intact.');
      expect(extracted.Acceptance, htmlOpenClose.join(' | ')).toBe('- Acceptance intact.');
      expect(extracted['Out of scope'], htmlOpenClose.join(' | ')).toBe('- Scope intact.');
    }

    const deepCommentListBody = `<!--\n${'- '.repeat(8000)}-->\n\n## Goal\nAfter comment.`;
    expect(extractIssueReviewSections(deepCommentListBody).Goal).toBe('After comment.');

    // PRRT_kwDORrcbFc6_d2mQ (F3): HTML declaration '>' terminators stay intact inside open lists (with or without nested marker).
    for (const htmlOpenClose of [
      ['<!DOCTYPE html', '- list line', '    >'],
      ['<!DOCTYPE html', '- list line', '    - >'],
    ] as const) {
      const listHtmlBody = [
        ...htmlOpenClose,
        '',
        '## Goal',
        'Goal after list HTML.',
        '',
        '## Do',
        '- Do after list HTML.',
        '',
        '## Acceptance',
        '- Acceptance after list HTML.',
        '',
        '## Out of scope',
        '- Scope after list HTML.',
      ].join('\n');
      const extracted = extractIssueReviewSections(listHtmlBody);
      expect(extracted.Goal, htmlOpenClose.join(' | ')).toBe('Goal after list HTML.');
      expect(extracted.Do, htmlOpenClose.join(' | ')).toBe('- Do after list HTML.');
      expect(extracted.Acceptance, htmlOpenClose.join(' | ')).toBe('- Acceptance after list HTML.');
      expect(extracted['Out of scope'], htmlOpenClose.join(' | ')).toBe('- Scope after list HTML.');

      const docAfterHtml = renderReviewInputDocument({
        pr: 46,
        round: 1,
        head_sha: HEAD,
        closed_issues: [106],
        issue_reads: [{ status: 'observed', issue: 106, title: 'List HTML terminator', body: listHtmlBody }],
        pr_body: { status: 'observed', text: 'Closes #106' },
        required_check: { status: 'success', completed_at: '2026-12-03T10:15:00Z', contexts: [] },
      });
      expect(docAfterHtml).toContain('Goal after list HTML.');
      expect(docAfterHtml).toContain('- Acceptance after list HTML.');
    }

    // PRRT_kwDORrcbFc6_d2mM (F2): Chinese issue-flow template headings match while unrelated headings stay excluded.
    const zhBody = [
      '## 现状（main@sha）',
      'Excluded status line.',
      '',
      '## 模块与位置',
      'Excluded module line.',
      '',
      '## 边界',
      'Excluded boundary line.',
      '',
      '## 目标',
      '实现中文标题提取。',
      '',
      '## 要做的',
      '- 支持要做的段落。',
      '',
      '## 验收',
      '- 验收条件通过。',
      '',
      '## 不做',
      '- 不做无关变更。',
    ].join('\n');
    const zhSections = extractIssueReviewSections(zhBody);
    expect(zhSections).toEqual({
      Goal: '实现中文标题提取。',
      Do: '- 支持要做的段落。',
      Acceptance: '- 验收条件通过。',
      'Out of scope': '- 不做无关变更。',
    });
    const zhDoc = renderReviewInputDocument({
      pr: 47,
      round: 1,
      head_sha: HEAD,
      closed_issues: [107],
      issue_reads: [{ status: 'observed', issue: 107, title: '中文模板', body: zhBody }],
      pr_body: { status: 'observed', text: 'Closes #107' },
      required_check: { status: 'success', completed_at: '2026-12-03T10:20:00Z', contexts: [] },
    });
    expect(zhDoc).toContain('实现中文标题提取。');
    expect(zhDoc).toContain('- 验收条件通过。');
    for (const excluded of ['Excluded status line.', 'Excluded module line.', 'Excluded boundary line.']) {
      expect(zhDoc).not.toContain(excluded);
    }

    expect(extractIssueReviewSections('## 目标 / Goal\nG1.').Goal).toBe('G1.');
    expect(extractIssueReviewSections('## Goal / 目标\nG2.\n\n## 1.2 / 要做的\nD1.\n\n## **验收**\nA1.\n\n## 不做\nO1.')).toEqual({
      Goal: 'G2.',
      Do: 'D1.',
      Acceptance: 'A1.',
      'Out of scope': 'O1.',
    });
    expect(extractIssueReviewSections('## **目标**\nBold zh goal.')).toEqual({
      Goal: 'Bold zh goal.',
      Do: null,
      Acceptance: null,
      'Out of scope': null,
    });

    // PRRT_kwDORrcbFc6_d2mK (F1): non-main base_ref / base_sha render in reviewInputDocument and reviewPacket (full & delta).
    const BASE_SHA = 'e'.repeat(40);
    const nonMainDoc = renderReviewInputDocument({
      pr: 48,
      round: 1,
      head_sha: HEAD,
      base_ref: 'release/v1.x',
      base_sha: BASE_SHA,
      closed_issues: [],
      issue_reads: [],
      pr_body: { status: 'observed', text: 'Release patch' },
      required_check: { status: 'success', completed_at: '2026-12-03T10:25:00Z', contexts: [] },
    });
    expect(nonMainDoc).toContain(`Subject SHA: ${HEAD}\nBase ref: release/v1.x\nBase SHA: ${BASE_SHA}\nFull PR diff base: release/v1.x (${BASE_SHA}) — use \`git diff ${BASE_SHA}...${HEAD}\` for the full PR diff.`);
    const fullPacket = reviewPacket(
      {
        pr: 48,
        action: 'start',
        head_ref: 'fix/release',
        head_sha: HEAD,
        base_ref: 'release/v1.x',
        base_sha: BASE_SHA,
        tier: 'medium',
        round: 1,
        seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: null }],
        writer_models: ['gemini-4-hydrogen-xhigh'],
        writer_family: 'google',
      },
      { seat: 'gatekeeper', reviewer_family: 'openai', delta_from: null },
      'codex',
    );
    expect(fullPacket).toContain(`PR base for the full diff: release/v1.x (${BASE_SHA}). Compare ${BASE_SHA}...${HEAD} instead of assuming main.`);
    expect(fullPacket).toContain('Grade only the lines that the PR changes; a defect that release/v1.x already has is a P3.');
    const deltaPacket = reviewPacket(
      {
        pr: 48,
        action: 'start',
        head_ref: 'fix/release',
        head_sha: HEAD,
        base_ref: 'release/v1.x',
        base_sha: BASE_SHA,
        tier: 'medium',
        round: 2,
        seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: 'd'.repeat(40) }],
        writer_models: ['gemini-4-hydrogen-xhigh'],
        writer_family: 'google',
      },
      { seat: 'gatekeeper', reviewer_family: 'openai', delta_from: 'd'.repeat(40) },
      'codex',
    );
    expect(deltaPacket).toContain(`PR base: release/v1.x (${BASE_SHA}).`);
    expect(deltaPacket).not.toContain('instead of assuming main');
    expect(deltaPacket).toContain('Grade only the lines that the PR changes; a defect that release/v1.x already has is a P3.');
  });
});
