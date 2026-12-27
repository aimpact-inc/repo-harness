import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { ALL_REFACTOR_DECISION_KINDS, knownFailure, REF_IMPACT_BATCH_UNAVAILABLE_REASONS, REFACTOR_DECISION_DIRECTORY, REFACTOR_DECISION_SCHEMA_VERSION, REFACTOR_RECOMMENDATION_FINGERPRINT_SCHEMA_VERSION, serializeRefactorDecision, type RefactorDecisionV1 } from 'archctx-contracts';
import { ArchitectureModelReader } from '../../src/effects/architecture/model-reader';
import {
  architectureRefactorVerifyCommand,
  decodeArchitectureModuleIndex,
  decodeArchitectureModuleDetail,
  decodeArchitectureRefactorDecisions,
  isArchitectureRequest,
  parseArchitectureRequest,
} from '../../src/core/operator/architecture';
import { readRefactorDecisions } from '../../src/effects/operator/architecture';
import { startOperatorServer } from '../../src/effects/operator/server';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { MODULE_ID, MODULE_NODE, MODULE_FLOW, moduleRepository, fixtureWrite, fixtureCommit, fixtureGit, fixtureYaml, writeStateMachine } from '../helpers/module-repository';
import { readArchitectureImpactBatch, readArchitectureView, readArchVerification } from '../../src/effects/architecture/architecture-read';
import { archVerifyCheck } from '../../src/core/architecture/arch-verify';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  archctxRefusal,
  architectureViolationCommand,
  constraintRecovery,
  constraintVerdict,
  decodeArchitectureMap,
  decodeArchitecturePullRequestsSource,
  flowSelectorKey,
  projectArchitectureMap,
  projectTestCoverage,
  retainSameCommitCleanMeasurements,
  withTestCoverage,
  withWorktreeConstraints,
  type ArchitectureFlowEvidenceV1,
  type ArchitectureFlowSelectorV1,
  type ArchitectureImpactV1,
  type ArchitectureMapFlowV1,
  type ArchitectureMapLayersInput,
  type ArchitectureMapNodeV1,
  type ArchitecturePullRequestsSource,
  type ArchitectureWorktreeConstraintsV1,
} from '../../src/core/operator/architecture-map';
import { advanceConstraints, type ConstraintHistory } from '../../src/core/operator/architecture-map-constraint-delta';
import type { WorktreeConstraintObservation, WorktreeConstraintRead } from '../../src/core/architecture/worktree-constraints';
import type { DevActivitySnapshotV2 } from '../../src/core/dev-activity/types';
import { architecturePullRequestsSource } from '../../src/core/dev-activity/architecture';
import type { TestsSnapshotV1 } from '../../src/core/operator/tests';
import { anchorsSection, collectArchitectureMap, debtSection, flowProofSection, layerDirectionSection, localMidnight, observeWorktreeConstraints, pullRequestBatchImpact, readCommitLineCounts, recheckCheckout, recheckLayers } from '../../src/effects/operator/architecture-map-worker';
import { ARCHCTX_REQUIRED_VERSION, decodeArchitectureDebtReport, decodeConstraintEvaluation, decodeDocsAnchorsReport, decodeFlowSelectorCheck } from '../../src/core/architecture/projection';
import { join } from 'node:path';
import { resolveCompatibleNodeRuntime } from '../../src/effects/architecture/archctx-provider';
import type { RunArchctxProcess } from '../../src/core/architecture/contracts';

const reader = new ArchitectureModelReader(import.meta.dir + '/../..');
const id = reader.list().modules[0].id;
const fixtures = [
  [decodeArchitectureModuleIndex, reader.list()],
  [decodeArchitectureModuleDetail, reader.detail(id)],
] as const;

describe('operator architecture decoders', () => {
  for (const [decode, fixture] of fixtures) {
    test(`${fixture.schema_version} accepts Phase A output and rejects every missing or extra field`, () => {
      expect(decode(fixture)).toEqual(fixture);
      const visit = (value: unknown, replace: (value: unknown) => unknown): void => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) { value.forEach((item, i) => visit(item, changed => replace(value.map((v, j) => i === j ? changed : v)))); return; }
        const record = value as Record<string, unknown>;
        expect(() => decode(replace({ ...record, private_field: '/private/root' }))).toThrow();
        for (const key of Object.keys(record)) {
          const missing = { ...record }; delete missing[key];
          expect(() => decode(replace(missing))).toThrow();
          visit(record[key], changed => replace({ ...record, [key]: changed }));
        }
      };
      visit(fixture, value => value);
      for (const value of [null, [], {}, { ...fixture, commit: '--output=/tmp/out' }]) expect(() => decode(value)).toThrow();
    });
  }
});


test('all real module details pass including required flows and nested sinks', () => {
  for (const module of reader.list().modules) expect(decodeArchitectureModuleDetail(reader.detail(module.id)).module.id).toBe(module.id);
});

test('a committed module with nine callees collapses overflow and rejects an empty group', () => {
  const root = moduleRepository();
  try {
    const template = JSON.parse(readFileSync(join(root, MODULE_NODE), 'utf8'));
    for (let index = 0; index < 9; index++) {
      const peer = `capability.test.peer-${index}`;
      const sourcePath = `src/peer-${index}.ts`;
      fixtureWrite(root, `.archcontext/model/nodes/${peer}.yaml`, fixtureYaml({
        ...template, id: peer, name: `Peer ${index}`, source: { include: [sourcePath] },
      }));
      fixtureWrite(root, sourcePath, 'export const read = () => 1;\n');
      fixtureWrite(root, `.archcontext/model/relations/relation.module.peer-${index}.yaml`, fixtureYaml({
        schemaVersion: 'archcontext.relation/v1', id: `relation.module.peer-${index}`, kind: 'calls',
        source: MODULE_ID, target: peer, intent: 'Read peer facts.',
      }));
    }
    fixtureCommit(root);
    const collapsed = new ArchitectureModelReader(root).detail(MODULE_ID);
    expect(decodeArchitectureModuleDetail(collapsed)).toEqual(collapsed);
    expect(collapsed.graph.nodes.some(node => node.kind === 'group')).toBe(true);
    const group = collapsed.graph.nodes.find(node => node.kind === 'group')!;
    expect(group).toMatchObject({ kind: 'group', count: 1, members: [{ id: 'capability.test.peer-8', name: 'Peer 8' }] });
    expect(() => decodeArchitectureModuleDetail({ ...collapsed, graph: { ...collapsed.graph, nodes: collapsed.graph.nodes.map(node => node === group ? { ...node, count: 0 } : node) } })).toThrow('architecture_module_detail_invalid');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects unsafe paths, enums and numbers with explicit failure codes', () => {
  const detail = reader.detail(id), index = reader.list();
  for (const value of ['/private/root', '../secret', 'a/../b', 'a//b', 'a/', 'a\\b', 'C:/private', 'a\u0000b']) {
    expect(() => decodeArchitectureModuleDetail({ ...detail, linked_docs: [{ path: value, kind: 'plan', status: null }] })).toThrow('architecture_module_detail_invalid');
  }
  for (const value of [-1, 1.5, '1', Infinity]) expect(() => decodeArchitectureModuleIndex({ ...index, modules: [{ ...index.modules[0], components: value }] })).toThrow('architecture_module_index_invalid');
  expect(() => decodeArchitectureModuleDetail({ ...detail, state: { ...detail.state, section3: 'made-up' } })).toThrow('architecture_module_detail_invalid');
});

test('request parser uses closed query fields and mode-specific full SHA inputs', () => {
  const path = '/api/v1/repositories/repo_0123456789abcdef/architecture/modules';
  expect(parseArchitectureRequest(new URL('http://localhost' + path))).toEqual({ kind: 'architecture_modules', repository_id: 'repo_0123456789abcdef' });
  expect(parseArchitectureRequest(new URL('http://localhost' + path + '/' + id + '/review-prompt?shard=1'))).toBeNull();
  expect(() => parseArchitectureRequest(new URL('http://localhost' + path + '?mode=module'))).toThrow('invalid_request');
  expect(parseArchitectureRequest(new URL('http://localhost' + path + '/bad-cap'))).toBeNull();
  const history = (query: string) => parseArchitectureRequest(new URL('http://localhost/api/v1/repositories/repo_0123456789abcdef/architecture/history' + query));
  const head = 'a'.repeat(40);
  expect(history('?offset=25&limit=25&ref=' + head)).toEqual({ kind: 'architecture_history', repository_id: 'repo_0123456789abcdef', offset: 25, limit: 25, ref: head });
  expect(isArchitectureRequest(history('?offset=0&limit=25'))).toBe(true);
  expect(history('?offset=0&limit=200')).toMatchObject({ limit: 200 });
  for (const query of ['?limit=25', '?offset=0', '?offset=0&limit=201', '?offset=0&limit=1000', '?offset=01&limit=25', '?offset=0&limit=25&ref=HEAD', '?offset=0&limit=25&cursor=x']) {
    expect(() => history(query)).toThrow('invalid_request');
  }
  const refactor = parseArchitectureRequest(new URL('http://localhost/api/v1/repositories/repo_0123456789abcdef/architecture/refactor'));
  expect(refactor).toEqual({ kind: 'architecture_refactor', repository_id: 'repo_0123456789abcdef' });
  expect(isArchitectureRequest(refactor)).toBe(true);
  expect(() => parseArchitectureRequest(new URL('http://localhost/api/v1/repositories/repo_0123456789abcdef/architecture/refactor?x=1'))).toThrow('invalid_request');
});


test('decodes both flow branches and linked documents from committed fixtures', () => {
  const root = moduleRepository();
  try {
    let source = new ArchitectureModelReader(root);
    const required = source.detail(MODULE_ID);
    expect(required.flows[0].applicability).toBe('required');
    expect(decodeArchitectureModuleDetail(required).linked_docs.length).toBeGreaterThan(0);
    const step = (required.flows[0] as Extract<typeof required.flows[number], { applicability: 'required' }>).steps[0] as Record<string, unknown>;
    expect(() => decodeArchitectureModuleDetail({ ...required, flows: [{ ...required.flows[0], steps: [{ ...step, evidence: { private: 'leak' } }] }] })).toThrow('architecture_module_detail_invalid');
    const flow = { schemaVersion: 'archcontext.flow/v1', id: 'flow.module.primary', capabilityId: MODULE_ID, name: 'No external interaction', applicability: 'not-applicable', rationale: 'This module has no external calls.' };
    fixtureWrite(root, MODULE_FLOW, fixtureYaml(flow)); fixtureCommit(root);
    source = new ArchitectureModelReader(root);
    const excluded = source.detail(MODULE_ID);
    expect(decodeArchitectureModuleDetail(excluded).flows[0].applicability).toBe('not-applicable');
    expect(() => decodeArchitectureModuleDetail({ ...excluded, flows: [{ ...excluded.flows[0], participants: [] }] })).toThrow('architecture_module_detail_invalid');
    const unsafeEntrypoint = { ...excluded.module.entrypoints![0], path: '/private/root' };
    expect(() => decodeArchitectureModuleDetail({ ...excluded, module: { ...excluded.module, entrypoints: [unsafeEntrypoint] } })).toThrow('architecture_module_detail_invalid');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

import { containsSecret } from '../../src/core/security/secret-patterns';
test('URL credential detection keeps normal query names and empty values safe', () => {
  for (const query of ['token=fake', 'key=fake', 'auth=fake', 'code=fake', 'sig=fake', 'signature=fake']) {
    expect(containsSecret('https://example.invalid/?' + query)).toBe(true);
  }
  for (const query of ['page=1', 'token=', 'monkey=fake', 'code_format=json', 'authorship=public']) {
    expect(containsSecret('https://example.invalid/?' + query)).toBe(false);
  }
  expect(containsSecret('tokens: null')).toBe(false);
});


test('accepts new model node kinds and reserves group for aggregate nodes', () => {
  const detail = reader.detail(id);
  const withKind = (kind: unknown) => ({ ...detail, graph: { ...detail.graph, nodes: detail.graph.nodes.map(node => node.id === id ? { ...node, kind } : node) } });
  expect(decodeArchitectureModuleDetail(withKind('future-node-kind')).graph.nodes.find(node => node.id === id)?.kind).toBe('future-node-kind');
  for (const kind of ['', 'group', null, 7]) expect(() => decodeArchitectureModuleDetail(withKind(kind))).toThrow('architecture_module_detail_invalid');
});

describe('architecture map', () => {
  const CAP = 'capability.pipeline.ledger';
  const PART = 'component.pipeline.store';
  const OTHER = 'capability.review.gate';
  const GONE = 'component.pipeline.gone';
  const FLOW = 'flow.pipeline.ledger';
  // Both step selectors have declared code and an archctx proof.
  const WRITE: ArchitectureFlowSelectorV1 = { entrypoint: 'entrypoint.pipeline.write', source_symbol: 'write', sink: 'sink.pipeline.store' };
  const DENY: ArchitectureFlowSelectorV1 = { entrypoint: 'entrypoint.review.deny', source_symbol: 'deny', sink: 'sink.review.reply' };
  const flows: ArchitectureMapFlowV1[] = [
    { id: 'flow.review.gate', capability: OTHER, name: 'Gate reviews', applicability: 'not-applicable', rationale: 'The gate makes no call.' },
    {
      id: FLOW, capability: CAP, name: 'Write a ledger row', applicability: 'required',
      participants: [{ id: 'ledger', node: CAP }, { id: 'store', node: PART }, { id: 'gate', node: OTHER }],
      steps: [{ id: 'store', from: 'ledger', to: 'store', label: 'Store the row', evidence: WRITE }],
      outcomes: [
        { id: 'stored', kind: 'success', label: 'Stored', steps: [{ id: 'ack', from: 'store', to: 'ledger', label: 'Acknowledge', evidence: WRITE }], terminal: { participant: 'ledger', label: 'Row kept' } },
        { id: 'refused', kind: 'error', label: 'Refused', steps: [{ id: 'deny', from: 'gate', to: 'ledger', label: 'Deny the row', evidence: DENY }], terminal: { participant: 'ledger', label: 'Row dropped' } },
      ],
    },
  ];
  const flowEvidence: ArchitectureFlowEvidenceV1[] = [
    { ...WRITE, node: CAP, source_path: 'src/ledger.ts', sink_path: 'src/store.ts', sink_symbol: 'put' },
    { ...DENY, node: OTHER, source_path: 'src/gate.ts', sink_path: 'src/reply.ts', sink_symbol: 'reply' },
  ];
  const mapNode = (nodeId: string, kind: string, parent: string | null = null): ArchitectureMapNodeV1 =>
    ({ id: nodeId, kind, name: nodeId, status: 'active', layer: 'core', parent, summary: `${nodeId} summary`, domain: kind === 'capability' ? nodeId.split('.')[1]! : null, namespace: null, mount: null });
  const whole = { paths: false, nodes: false, relations: false, flow_steps: false, dependents: false, model: false } as const;
  // Map-layer values in the shape `architectureImpact` gives them; the worker tests below read real archctx answers.
  const todayImpact: ArchitectureImpactV1 = {
    paths: [
      { path: 'README.md', added: 2, deleted: 2, owners: [], reason_codes: [] },
      { path: 'assets/logo.png', added: null, deleted: null, owners: [PART], reason_codes: ['binary-diff'] },
      // A deleted path keeps the owner it had at the base, here a node the change removed.
      { path: 'src/gone.ts', added: 0, deleted: 4, owners: [GONE], reason_codes: [] },
      { path: 'src/ledger.ts', added: 1, deleted: 0, owners: [CAP], reason_codes: [] },
      { path: 'src/store.ts', added: 3, deleted: 1, owners: [PART], reason_codes: [] },
    ],
    unowned_paths: ['README.md'],
    nodes: [{ id: CAP, files: 1 }, { id: GONE, files: 1 }, { id: PART, files: 2 }],
    dependents: [{ id: CAP, touched: PART, relations: ['relation.a'] }],
    dependency_coverage: 'complete',
    flow_steps: { status: 'known', reason_codes: [], items: [{ flow: 'flow.pipeline.ledger', step: 'store', outcome: null, reason_codes: ['head-lines-changed'] }] },
    truncated: whole,
  };
  const prImpact: ArchitectureImpactV1 = {
    paths: [
      { path: 'README.md', added: null, deleted: null, owners: [], reason_codes: ['paths-only'] },
      { path: 'src/store.ts', added: null, deleted: null, owners: [PART], reason_codes: ['paths-only'] },
    ],
    unowned_paths: ['README.md'],
    nodes: [{ id: PART, files: 1 }],
    dependents: [{ id: CAP, touched: PART, relations: ['relation.a'] }],
    dependency_coverage: 'complete',
    flow_steps: { status: 'unknown', reason_codes: ['line-impact-unavailable', 'ref-code-facts-unavailable'], items: null },
    truncated: whole,
  };
  const layers: ArchitectureMapLayersInput = {
    changes: {
      state: 'ok', since: '2026-10-27T00:00:00.000Z', base: 'b'.repeat(40),
      // Newest first; a removed node owns the deleted path it had at the base.
      commits: [{ sha: 'd'.repeat(40), subject: 'Store rows (#7)', nodes: [PART] }, { sha: '9'.repeat(40), subject: 'Drop the old store', nodes: [GONE, CAP] }],
      model: [
        { kind: 'flows', id: 'flow.pipeline.ledger', change: 'changed', fields: ['steps'] },
        { kind: 'nodes', id: GONE, change: 'removed', fields: ['id', 'kind', 'name'] },
        { kind: 'nodes', id: PART, change: 'added', fields: ['id', 'kind', 'name'] },
        { kind: 'relations', id: 'relation.a', change: 'added', fields: ['id', 'source', 'target'] },
      ],
      ...todayImpact,
    },
    pull_requests: {
      state: 'ok', observed_at: '2026-10-27T08:59:00.000Z',
      pull_requests: [
        { number: 7, title: 'Store rows', url: 'https://github.com/acme/widgets/pull/7', head_sha: 'e'.repeat(40), impact: { state: 'ok', ...prImpact } },
        { number: 8, title: 'Big change', url: 'https://github.com/acme/widgets/pull/8', head_sha: 'f'.repeat(40), impact: { state: 'unavailable', reason: 'files_truncated' } },
        { number: 9, title: 'No head', url: 'https://github.com/acme/widgets/pull/9', head_sha: null, impact: { state: 'unavailable', reason: 'head_missing' } },
        { number: 10, title: 'Odd path', url: 'https://github.com/acme/widgets/pull/10', head_sha: 'a'.repeat(40),
          impact: { state: 'unavailable', reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'native-context-arguments-invalid' } },
      ],
    },
    violations: {
      debt: { state: 'ok', items: [{ kind: 'unowned-path', nodes: [], paths: ['src/orphan.ts'] }, { kind: 'ambiguous-owner', nodes: [CAP, OTHER], paths: ['docs/shared.md'] }] },
      flows: { state: 'ok', selectors: 3, proven: 1, unproven: 2, used_unproven: 1, unprovable: [{ id: OTHER, diagnostics: 1 }, { id: CAP, diagnostics: 2 }],
        evidence: [{ ...WRITE, status: 'proven', call_sites: [{ path: 'src/ledger.ts', line: 17 }, { path: 'src/ledger.ts', line: null }] }, { ...DENY, status: 'no-direct-call', call_sites: [] }] },
      anchors: { state: 'ok', citations: 5, nodes: [{ id: CAP, findings: [
        { kind: 'line-moved', origin: 'document', path: 'docs/ledger.md', line: 12, citation: 'src/ledger.ts:17' },
        { kind: 'missing-symbol', origin: 'node-summary', path: null, line: null, citation: '`put`' },
      ] }] },
      dependencies: { state: 'ok', edges: [{ source: OTHER, target: CAP, imports: 2 }] },
      // Every fixture node is in `core`, so no pair can import against the order.
      layer_direction: { state: 'ok', imports: 12, edges: [] },
    },
    tests: { state: 'unavailable', reason: 'tests_pending' },
    decisions: { state: 'ok', items: [
      { id: 'ADR-0002-gate', title: 'Gate reviews', status: null, decided_at: null, applies_to: [OTHER], supersedes: ['ADR-0001-ledger'], path: 'docs/adr/ADR-0002-gate.md' },
      { id: 'ADR-0001-ledger', title: 'Keep one ledger', status: 'accepted', decided_at: '2026-10-01', applies_to: [CAP, PART], supersedes: [], path: 'docs/adr/ADR-0001-ledger.md' },
    ] },
  };
  const input = {
    repository_id: 'repo_0123456789abcdef', commit: 'c'.repeat(40), head_ref: 'main', archctx_version: '0.11.2', collected_at: '2026-10-27T09:00:00.000Z', layers,
    layer_order: { state: 'ok', layers: ['cli', 'core'] } as const,
    nodes: [mapNode(OTHER, 'capability'), mapNode(PART, 'component', CAP), mapNode(CAP, 'capability')],
    relations: [{ id: 'relation.b', kind: 'calls', source: CAP, target: OTHER, intent: 'Gate.', protocol: 'http' }, { id: 'relation.a', kind: 'calls', source: CAP, target: PART, intent: 'Store.', protocol: null }],
    flows, flow_evidence: flowEvidence,
  };
  const pending: ArchitecturePullRequestsSource = { state: 'unavailable', reason: 'dev_activity_pending' };
  const projected = () => projectArchitectureMap({
    ...input,
    sizes: { state: 'ok', lines: new Map([['src/store.ts', 30], ['src/ledger.ts', 12], ['README.md', 5], ['src/gate.ts', 0]]),
      owners: new Map<string, string | null>([['src/store.ts', PART], ['src/ledger.ts', CAP], ['README.md', null], ['src/gate.ts', OTHER]]) },
    dependencies: { state: 'ok', matrix: [{ from: CAP, to: OTHER, imports: 4 }, { from: OTHER, to: CAP, imports: 0 }, { from: CAP, to: CAP, imports: 9 }] },
  });

  test('a file counts for its owner and every ancestor; unowned files, self imports and zero counts are left out', () => {
    const map = projected();
    expect(map.sizes).toEqual({ state: 'ok', nodes: [{ id: CAP, files: 2, lines: 42 }, { id: OTHER, files: 1, lines: 0 }, { id: PART, files: 1, lines: 30 }] });
    expect(map.dependencies).toEqual({ state: 'ok', edges: [{ source: CAP, target: OTHER, imports: 4 }] });
    expect(map.nodes.map(entry => entry.id)).toEqual([CAP, OTHER, PART]);
    expect(map.relations.map(entry => entry.id)).toEqual(['relation.a', 'relation.b']);
    expect(decodeArchitectureMap(JSON.parse(JSON.stringify(map)))).toEqual(map);
  });

  test('an owner the model does not name fails the projection; an unavailable source passes through with its reason', () => {
    expect(() => projectArchitectureMap({ ...input, sizes: { state: 'ok', lines: new Map([['src/x.ts', 1]]), owners: new Map([['src/x.ts', 'capability.gone.node']]) },
      dependencies: { state: 'unavailable', reason: 'code_facts_unavailable' } })).toThrow('architecture_map_invalid');
    const map = projectArchitectureMap({ ...input, sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'code_facts_other_commit' } });
    expect([map.sizes, map.dependencies]).toEqual([{ state: 'unavailable', reason: 'model_worktree_dirty' }, { state: 'unavailable', reason: 'code_facts_other_commit' }]);
  });

  test('the decoder refuses extra fields, broken references and imports that do not join two capabilities', () => {
    const map = JSON.parse(JSON.stringify(projected()));
    const copyNode = (node: ArchitectureMapNodeV1, nodeId: string, kind: string) => ({ ...node, id: nodeId, kind, name: nodeId, parent: null });
    const refused = (change: (copy: typeof map) => void) => {
      const copy = JSON.parse(JSON.stringify(map));
      change(copy);
      expect(() => decodeArchitectureMap(copy)).toThrow('architecture_map_invalid');
    };
    refused(copy => { copy.extra = 1; });
    refused(copy => { copy.nodes[0].path = '/Users/someone/repo'; });
    refused(copy => { copy.nodes.push(copy.nodes[0]); });
    refused(copy => { copy.nodes[2].parent = 'capability.gone.node'; });
    refused(copy => { copy.nodes[0].parent = PART; });
    refused(copy => { copy.nodes[1].summary = 'Reads /opt/company/private.env'; });
    refused(copy => { copy.nodes[1].name = 'C:\\Users\\someone\\secret'; });
    refused(copy => { copy.relations[0].intent = 'Write [/home/someone/.ssh/key]'; });
    refused(copy => { copy.relations[0].target = 'capability.gone.node'; });
    refused(copy => { copy.sizes.nodes[0].id = 'capability.gone.node'; });
    refused(copy => { copy.sizes.nodes[0].files = 0; });
    refused(copy => { copy.dependencies.edges[0].target = PART; });
    refused(copy => { copy.dependencies.edges[0].target = CAP; });
    refused(copy => { copy.dependencies = { state: 'unavailable', reason: 'stale' }; });
    refused(copy => { copy.commit = 'HEAD'; });
    // v7 header, node and relation fields: grammar, and each kind field exactly on its own kind.
    for (const headRef of ['feat/a..b', 'a'.repeat(256), '-x', 'feat/', 'feat//x', 'a b', 'HEAD@{1}', 'x.lock', undefined]) refused(copy => { copy.head_ref = headRef; });
    for (const version of ['latest', '0.11', 'v0.11.2', '']) refused(copy => { copy.archctx_version = version; });
    refused(copy => { copy.nodes[0].domain = null; });
    refused(copy => { copy.nodes[0].domain = 'Pipeline'; });
    refused(copy => { copy.nodes[2].domain = 'pipeline'; });
    refused(copy => { copy.nodes[2].namespace = { type: 'container' }; });
    refused(copy => { copy.nodes[2].mount = { source: null, target: null, mode: 'ro', order: 0 }; });
    refused(copy => { delete copy.nodes[2].mount; });
    refused(copy => { copy.relations[0].protocol = 'http\ngrpc'; });
    refused(copy => { copy.relations[0].protocol = 'unix:/run/private.sock'; });
    refused(copy => { delete copy.relations[1].protocol; });
    const namespaceNode = { ...copyNode(map.nodes[2], 'component.pipeline.host', 'namespace'), namespace: { type: 'host' } };
    const mountNode = { ...copyNode(map.nodes[2], 'component.pipeline.data', 'mount'), mount: { source: 'data', target: null, mode: 'rw', order: 0 } };
    const detached = decodeArchitectureMap({ ...map, head_ref: null, nodes: [...map.nodes, namespaceNode, mountNode] });
    expect([detached.head_ref, detached.nodes.at(-2)?.namespace, detached.nodes.at(-1)?.mount]).toEqual([null, { type: 'host' }, { source: 'data', target: null, mode: 'rw', order: 0 }]);
    for (const [kind, field, value] of [['namespace', 'namespace', { type: 'cgroup' }], ['namespace', 'namespace', null], ['mount', 'mount', { source: 'data', target: '/var/lib/x', mode: 'rw', order: 0 }],
      ['mount', 'mount', { source: 'data', target: null, mode: 'rx', order: 0 }], ['mount', 'mount', { source: 'data', target: null, mode: 'rw', order: -1 }], ['mount', 'mount', null]] as const) {
      expect(() => decodeArchitectureMap({ ...map, nodes: [...map.nodes, { ...(kind === 'mount' ? mountNode : namespaceNode), [field]: value }] })).toThrow('architecture_map_invalid');
    }
    // The layer order is archctx's `model.layers`: non-empty, unique, and it names every node layer.
    refused(copy => { copy.layer_order.layers = []; });
    refused(copy => { copy.layer_order.layers = ['core', 'core']; });
    refused(copy => { copy.layer_order.layers = ['cli']; });
    refused(copy => { copy.layer_order.layers = ['Core']; });
    refused(copy => { copy.layer_order = { state: 'unavailable', reason: 'layer_order_not_read' }; });
    refused(copy => { delete copy.layer_order; });
    // Without an order there is no layer-direction answer either.
    const unordered = { state: 'unavailable', reason: 'model_layers_undeclared' };
    expect(decodeArchitectureMap({ ...map, layer_order: unordered, layers: { ...map.layers, violations: { ...map.layers.violations, layer_direction: unordered } } }).layer_order.state).toBe('unavailable');
  });

  test('model prose never carries an absolute path, and a dirty source tree withholds import counts', () => {
    const root = realpathSync(moduleRepository());
    try {
      const nodeText = readFileSync(join(root, MODULE_NODE), 'utf8');
      expect(nodeText).toContain('Read a committed module.');
      fixtureWrite(root, MODULE_NODE, nodeText.replace('Read a committed module.', 'Reads /opt/company/private.env'));
      fixtureCommit(root);
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      if (!result.ok) throw new Error('worker failed');
      expect(result.snapshot.nodes.find(entry => entry.id === MODULE_ID)?.summary).toBe('Reads [private path]');
      expect(JSON.stringify(result.snapshot)).not.toContain('/opt/');
      expect(result.snapshot.dependencies).toEqual({ state: 'unavailable', reason: 'code_facts_unavailable' });
      // The CodeGraph index covers the working tree, so an uncommitted source edit withholds import counts; line counts stay.
      fixtureWrite(root, 'src/module/read.ts', 'export const read = () => 2;\nexport const more = 1;\n');
      const edited = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      expect(edited.ok && [edited.snapshot.sizes.state, edited.snapshot.dependencies]).toEqual(['ok', { state: 'unavailable', reason: 'code_facts_worktree_dirty' }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a checkout or edit between the two checks of a cycle drops the counts it can reach', () => {
    const commit = 'c'.repeat(40);
    const clean = { head: commit, ref: { name: 'main' }, modelClean: true, treeClean: true };
    const read = { sizes: { state: 'ok', lines: new Map(), owners: new Map() }, dependencies: { state: 'ok', matrix: [] } } as const;
    const changed = { state: 'unavailable', reason: 'checkout_changed' } as const;
    expect(recheckCheckout(commit, clean, clean, read)).toEqual(read);
    expect(recheckCheckout(commit, clean, { ...clean, head: 'd'.repeat(40) }, read)).toEqual({ sizes: changed, dependencies: changed });
    expect(recheckCheckout(commit, { ...clean, head: null }, clean, read)).toEqual({ sizes: changed, dependencies: changed });
    expect(recheckCheckout(commit, clean, { ...clean, modelClean: false, treeClean: false }, read)).toEqual({ sizes: changed, dependencies: changed });
    expect(recheckCheckout(commit, clean, { ...clean, treeClean: false }, read)).toEqual({ sizes: read.sizes, dependencies: changed });
    expect(recheckCheckout(commit, clean, { ...clean, treeClean: null }, read)).toEqual({ sizes: read.sizes, dependencies: changed });
    // An unavailable source keeps its own reason.
    const dirty = { sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'code_facts_worktree_dirty' } } as const;
    expect(recheckCheckout(commit, clean, { ...clean, head: 'd'.repeat(40) }, dirty)).toEqual(dirty);
  });

  test('the worker maps a committed model with git line counts and its decisions, and imports fail closed without a CodeGraph index', () => {
    const root = realpathSync(moduleRepository());
    try {
      fixtureWrite(root, 'docs/adr/ADR-0001-committed-reads.md', `---\nschemaVersion: archcontext.adr/v1\ntitle: Read committed modules\ndecidedAt: 2026-10-27\nappliesTo:\n  - ${MODULE_ID}\n---\n\n# ADR-0001\n`);
      fixtureCommit(root);
      const commit = fixtureGit(root, ['rev-parse', 'HEAD']).trim();
      expect(readCommitLineCounts(root, commit)?.get('src/module/read.ts')).toBe(1);
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      if (!result.ok) throw new Error('worker failed');
      const map = result.snapshot;
      expect(map.commit).toBe(commit);
      expect([map.head_ref, map.archctx_version]).toEqual([fixtureGit(root, ['symbolic-ref', '--short', 'HEAD']), ARCHCTX_REQUIRED_VERSION]);
      // The domain comes from archctx's capability profile.
      expect(map.nodes.map(entry => [entry.id, entry.parent, entry.domain])).toEqual([[MODULE_ID, null, 'test'], ['component.module.core', MODULE_ID, null]]);
      expect(map.relations.map(entry => entry.id)).toEqual(['relation.module.core']);
      // The flow and the code its step selector names come from the same export.
      const read = { id: 'read', from: 'module', to: 'core', label: 'Read facts', evidence: { entrypoint: 'entrypoint.module.read', source_symbol: 'read', sink: 'sink.module.core' } };
      expect(map.flows).toEqual([{ id: 'flow.module.primary', capability: MODULE_ID, name: 'Read module facts', applicability: 'required',
        participants: [{ id: 'module', node: MODULE_ID }, { id: 'core', node: 'component.module.core' }], steps: [read],
        outcomes: (['success', 'error'] as const).map(kind => ({ id: kind, kind, label: kind, steps: [read], terminal: { participant: 'module', label: kind } })) }]);
      expect(map.flow_evidence).toEqual([{ ...read.evidence, node: MODULE_ID, source_path: 'src/module/read.ts', sink_path: 'src/module/core.ts', sink_symbol: 'project' }]);
      expect(map.sizes).toEqual({ state: 'ok', nodes: [{ id: MODULE_ID, files: 2, lines: 2 }] });
      expect(map.dependencies.state).toBe('unavailable');
      // The decisions come from the same `export native` as the model; the fixture declares no ordered layers.
      expect(map.layers.decisions).toEqual({ state: 'ok', items: [{ id: 'ADR-0001-committed-reads', title: 'Read committed modules', status: null, decided_at: '2026-10-27',
        applies_to: [MODULE_ID], supersedes: [], path: 'docs/adr/ADR-0001-committed-reads.md' }] });
      expect(map.layers.violations.layer_direction).toEqual({ state: 'unavailable', reason: 'model_layers_undeclared' });
      expect(map.layer_order).toEqual({ state: 'unavailable', reason: 'model_layers_undeclared' });
      expect(JSON.stringify(map)).not.toContain(root);
      // Today's changes need a base before today and one commit inside the window.
      baseBeforeToday(root);
      dated('2026-10-27T12:00:00Z', () => {
        fixtureWrite(root, 'src/module/read.ts', 'export const read = () => 2;\n');
        fixtureCommit(root);
      });
      // `archctx resolve` reads the worktree model, so an edited model hides the line counts.
      fixtureWrite(root, '.archcontext/model/nodes/component.module.extra.yaml', fixtureYaml({ schemaVersion: 'archcontext.node/v2', id: 'component.module.extra', kind: 'component', name: 'Extra', status: 'active', summary: 'Extra.', parent: MODULE_ID }));
      const dirty = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      expect(dirty.ok && [dirty.snapshot.sizes, dirty.snapshot.dependencies]).toEqual([
        { state: 'unavailable', reason: 'model_worktree_dirty' }, { state: 'unavailable', reason: 'model_worktree_dirty' }]);
      // Today's changes read only commits, so the edited model does not withhold them.
      expect(dirty.ok && [dirty.snapshot.layers.changes.state, dirty.snapshot.layers.violations.debt]).toEqual([
        'ok', { state: 'unavailable', reason: 'model_worktree_dirty' }]);
      // A PR source passes through with its own reason; the PR owners would read the edited model, so a ready source is withheld.
      expect(dirty.ok && dirty.snapshot.layers.pull_requests).toEqual({ state: 'unavailable', reason: 'dev_activity_pending' });
      const dirtyPrs = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z',
        { state: 'ok', observed_at: '2026-10-27T08:59:00.000Z', pull_requests: [] });
      expect(dirtyPrs.ok && dirtyPrs.snapshot.layers.pull_requests).toEqual({ state: 'unavailable', reason: 'model_worktree_dirty' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a declared step path that the public-path guard refuses is withheld, and the rest of the flow stays; so are mount paths and relation protocols', () => {
    const root = realpathSync(moduleRepository());
    try {
      const node = JSON.parse(readFileSync(join(root, MODULE_NODE), 'utf8'));
      node.source.include = ['src/module/**', 'app/**'];
      node.source.entrypoints[0].path = 'app/(group)/read.ts';
      fixtureWrite(root, MODULE_NODE, fixtureYaml(node));
      fixtureWrite(root, 'app/(group)/read.ts', 'export const read = () => 1;\n');
      // A mount target is absolute in its namespace, so the prose guard withholds it; a relative source stays.
      const entity = (id: string, kind: string, fields: object) => fixtureWrite(root, `.archcontext/model/nodes/${id}.yaml`,
        fixtureYaml({ schemaVersion: 'archcontext.node/v2', id, kind, name: id, status: 'active', summary: `${kind} node.`, ...fields }));
      entity('namespace.module.host', 'namespace', { namespace: { type: 'container' } });
      entity('mount.module.data', 'mount', { parent: 'namespace.module.host', mount: { source: 'data', target: '/var/lib/module', mode: 'ro', order: 1 } });
      const relation = '.archcontext/model/relations/relation.module.core.yaml';
      fixtureWrite(root, relation, fixtureYaml({ ...JSON.parse(readFileSync(join(root, relation), 'utf8')), protocol: 'grpc /opt/private.sock' }));
      fixtureCommit(root);
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      if (!result.ok) throw new Error('worker failed');
      expect(result.snapshot.nodes.filter(entry => entry.kind !== 'capability' && entry.kind !== 'component').map(entry => [entry.id, entry.namespace, entry.mount])).toEqual([
        ['mount.module.data', null, { source: 'data', target: null, mode: 'ro', order: 1 }], ['namespace.module.host', { type: 'container' }, null]]);
      expect(result.snapshot.relations.map(entry => entry.protocol)).toEqual(['grpc [private path]']);
      fixtureGit(root, ['checkout', '-q', '--detach']);
      const detached = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      expect(detached.ok && detached.snapshot.head_ref).toBeNull();
      expect(result.snapshot.flow_evidence).toEqual([{ entrypoint: 'entrypoint.module.read', source_symbol: 'read', sink: 'sink.module.core', node: MODULE_ID,
        source_path: null, sink_path: 'src/module/core.ts', sink_symbol: 'project' }]);
      expect(result.snapshot.flows.map(entry => entry.id)).toEqual(['flow.module.primary']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the worker takes the layer order from archctx\'s export of the committed manifest, and archctx refuses a node layer outside it', () => {
    const root = realpathSync(moduleRepository());
    try {
      const manifest = '.archcontext/manifest.yaml';
      const declared = fixtureYaml({ schemaVersion: 'archcontext.manifest/v1', model: { layout: 'split', root: '.archcontext/model', layers: ['entry', 'core'] }, runtime: { contextBudgetBytes: 12288 } });
      fixtureWrite(root, manifest, declared);
      fixtureCommit(root);
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      if (!result.ok) throw new Error('worker failed');
      expect(result.snapshot.layer_order).toEqual({ state: 'ok', layers: ['entry', 'core'] });
      // The model declares layers but no layer-direction constraint, so there is nothing to check.
      expect(result.snapshot.layers.violations.layer_direction).toEqual({ state: 'unavailable', reason: 'layer_direction_undeclared' });
      // A committed layer-direction constraint runs `archctx constraints check`; the fixture has no CodeGraph index.
      fixtureWrite(root, '.archcontext/model/constraints/constraint.module.layer-direction.yaml', fixtureYaml({
        schemaVersion: 'archcontext.constraint/v1', id: 'constraint.module.layer-direction', name: 'Layer direction', severity: 'warning',
        scope: {}, rule: { type: 'layer-direction' }, rationale: 'Entry may import core; core may not import entry.',
      }));
      fixtureCommit(root);
      const constrained = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      expect(constrained.ok && constrained.snapshot.layers.violations.layer_direction).toEqual({ state: 'unavailable', reason: 'code_facts_unavailable' });
      const core = '.archcontext/model/nodes/component.module.core.yaml';
      fixtureWrite(root, core, fixtureYaml({ ...JSON.parse(readFileSync(join(root, core), 'utf8')), layer: 'web' }));
      fixtureCommit(root);
      // archctx's refusal keeps its own codes; a registered path that is gone fails in git, with no archctx code.
      expect(collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending))
        .toEqual({ id: 'repo_0123456789abcdef', ok: false, reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'native-context-model-invalid' });
      expect(collectArchitectureMap('repo_0123456789abcdef', join(root, 'gone'),'2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending))
        .toEqual({ id: 'repo_0123456789abcdef', ok: false, reason: 'model_unavailable' });
      // An archctx child that dies before it answers is an install fault, not a fault of the repository.
      const nodeOptions = process.env.NODE_OPTIONS;
      process.env.NODE_OPTIONS = `--require ${join(root, 'missing-module.cjs')}`;
      try {
        expect(collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending))
          .toEqual({ id: 'repo_0123456789abcdef', ok: false, reason: 'archctx_failed' });
      } finally {
        if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = nodeOptions;
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a stale state machine anchor marks its capability in the debt part, and a kind outside the map list makes the part unavailable', () => {
    const root = realpathSync(moduleRepository());
    try {
      writeStateMachine(root);
      fixtureCommit(root);
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T09:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      if (!result.ok) throw new Error('worker failed');
      // The broken rule carries a finding mark, so archctx reports no rule item for it; debt diagnostics and rh arch action stay intact.
      expect(result.snapshot.layers.violations.debt).toEqual({
        state: 'ok',
        items: [{
          kind: 'state-machine-stale',
          nodes: [MODULE_ID],
          paths: ['src/module/read.ts'],
          message: 'state-machine.module.read · event · finish · anchor-unconfirmed',
          action: 'rh arch state-machines check --json',
        }],
      });
      expect(architectureViolationCommand('debt')).toBe('rh arch debt --json');
      const read = readArchitectureView(root, ['debt', '--json']);
      if (!read.ok) throw new Error('debt failed');
      const report = decodeArchitectureDebtReport(read.data);
      const known = new Set(result.snapshot.nodes.map(node => node.id));
      expect(debtSection({
        ...report,
        items: report.items.map(item => ({ ...item, severity: 'warning', message: 'Check /Users/alice/secret', action: 'archctx plan --id x' } as unknown as typeof item)),
      }, known)).toEqual({
        state: 'ok',
        items: [{
          kind: 'state-machine-stale',
          nodes: [MODULE_ID],
          paths: ['src/module/read.ts'],
          severity: 'warning',
          message: 'Check [private path]',
          action: 'rh arch debt --json',
        }],
      });
      expect(debtSection({ ...report, items: report.items.map(item => ({ ...item, kind: 'practice-regression' as const })) }, known))
        .toEqual({ state: 'unavailable', reason: 'archctx_failed' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('composite verify keeps an unavailable flow error and reports the other checks', () => {
    const root = realpathSync(moduleRepository());
    try {
      const policy = { provider: 'archctx', applyMode: 'manual', requiredVersion: ARCHCTX_REQUIRED_VERSION, timeoutMs: 120_000 } as const;
      const head = fixtureGit(root, ['rev-parse', 'HEAD']);
      const verify = readArchVerification(root, head, head, { policy });
      if (!verify.ok) throw new Error(verify.error.message);
      const { code, message } = knownFailure('AC_CODE_FACTS_UNAVAILABLE', 'index-missing');
      expect(verify.checks.flows).toMatchObject({ ok: false, error: { code, message } });
      expect(archVerifyCheck('flows', verify.checks.flows)).toMatchObject({ status: 'unavailable', count: 0 });
      expect(archVerifyCheck('validate', verify.checks.validate)).toMatchObject({ status: 'findings', count: 1 });
      expect(archVerifyCheck('debt', verify.checks.debt)).toMatchObject({ status: 'pass', count: 0 });
      expect(archVerifyCheck('projection', verify.checks.projection)).toMatchObject({ status: 'pass', count: 0 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('today\'s changes carry archctx\'s impact as given, and an answer that names a node the map lacks drops only that layer', () => {
    const map = projected();
    // No local roll-up, owner choice or model diff: the layer is archctx's answer.
    expect(map.layers.changes).toEqual(layers.changes);
    // Decisions and flow proofs pass through sorted by id; layer direction keeps the collector's answer.
    expect(map.layers.decisions.items.map(item => item.id)).toEqual(['ADR-0001-ledger', 'ADR-0002-gate']);
    expect(map.layers.violations.flows).toEqual({ state: 'ok', selectors: 3, proven: 1, unproven: 2, used_unproven: 1, unprovable: [{ id: CAP, diagnostics: 2 }, { id: OTHER, diagnostics: 1 }],
      evidence: [{ ...WRITE, status: 'proven', call_sites: [{ path: 'src/ledger.ts', line: 17 }, { path: 'src/ledger.ts', line: null }] }, { ...DENY, status: 'no-direct-call', call_sites: [] }] });
    expect(map.layers.violations.layer_direction).toEqual({ state: 'ok', imports: 12, edges: [] });
    // archctx may report a stale anchor with no path; that is a valid debt item, not a broken map.
    const anchorOnly = projectArchitectureMap({ ...input, sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'model_worktree_dirty' },
      layers: { ...layers, violations: { ...layers.violations, debt: { state: 'ok', items: [{ kind: 'stale-anchor', nodes: [PART], paths: [] }] } } } });
    expect(anchorOnly.layers.violations.debt).toEqual({ state: 'ok', items: [{ kind: 'stale-anchor', nodes: [PART], paths: [] }] });
    const changes = layers.changes.state === 'ok' ? layers.changes : null;
    const withChanges = (value: ArchitectureMapLayersInput['changes']) => projectArchitectureMap({
      ...input, sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'model_worktree_dirty' },
      layers: { ...layers, changes: value },
    });
    const failed = { state: 'unavailable', reason: 'archctx_failed' } as const;
    // A removed node owns a path only while the model change says the change removed it.
    expect(withChanges({ ...changes!, model: changes!.model.filter(entry => entry.id !== GONE) }).layers.changes).toEqual(failed);
    expect(withChanges({ ...changes!, dependents: [{ id: OTHER, touched: CAP, relations: ['relation.gone'] }] }).layers.changes).toEqual(failed);
    const unknown = withChanges({ ...changes!, paths: changes!.paths.map(entry => (entry.path === 'src/store.ts' ? { ...entry, owners: ['capability.gone.node'] } : entry)) });
    expect(unknown.layers.changes).toEqual(failed);
    expect(unknown.layers.violations.debt.state).toBe('ok');
    // A valid answer with a path that the public-path guard refuses keeps its own reason, not archctx's.
    for (const path of ['app/(marketing)/page.tsx', 'app/[slug]/page.tsx']) {
      const notPublic = withChanges({ ...changes!, paths: [...changes!.paths, { path, added: 1, deleted: 0, owners: [], reason_codes: [] }], unowned_paths: [...changes!.unowned_paths, path] });
      expect(notPublic.layers.changes).toEqual({ state: 'unavailable', reason: 'path_not_public' });
      expect(notPublic.layers.violations.debt.state).toBe('ok');
    }
    // A path the guard refuses next to a broken owner is still a broken answer.
    expect(withChanges({ ...changes!, paths: [...changes!.paths, { path: 'app/[slug]/page.tsx', added: 1, deleted: 0, owners: ['capability.gone.node'], reason_codes: [] }] }).layers.changes).toEqual(failed);
    // archctx's own refusal passes through with its codes.
    const refused = withChanges({ state: 'unavailable', reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'native-context-model-invalid' });
    expect(decodeArchitectureMap(JSON.parse(JSON.stringify(refused))).layers.changes)
      .toEqual({ state: 'unavailable', reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'native-context-model-invalid' });
  });

  test('an archctx refusal keeps archctx\'s codes as opaque tokens of the archctx shape', () => {
    const refusal = archctxRefusal('AC_SCHEMA_INVALID', 'native-document-marker-invalid');
    expect(refusal).toEqual({ state: 'unavailable', reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'native-document-marker-invalid' });
    expect(archctxRefusal('AC_PRECONDITION_FAILED', undefined)).toEqual({ state: 'unavailable', reason: 'archctx_error', code: 'AC_PRECONDITION_FAILED', reason_code: null });
    for (const [code, reasonCode] of [['schema invalid', null], [7, null], ['AC_SCHEMA_INVALID', 'Bad Reason'], ['AC_SCHEMA_INVALID', 3]] as const) expect(archctxRefusal(code, reasonCode)).toBeNull();
    const map = projectArchitectureMap({ ...input, sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'model_worktree_dirty' },
      layers: { ...layers, violations: { ...layers.violations, flows: refusal! } } });
    expect(decodeArchitectureMap(JSON.parse(JSON.stringify(map))).layers.violations.flows).toEqual(refusal!);
  });

  test('test coverage counts each projected file once per capability by its daily result', () => {
    const file = (name: string, capabilities: string[]) => ({ file: `tests/${name}.test.ts`, capabilities: capabilities.map(capability => ({ id: capability, via: ['import' as const] })), command: `bun run test:files tests/${name}.test.ts --timeout 60000 --max-concurrency 1` });
    const cases = (...results: ('passed' | 'failed' | 'skipped')[]) => results.map((result, index) => ({ suite: null, name: `case ${index}`, result, duration_ms: 1 }));
    const snapshot: TestsSnapshotV1 = {
      protocol: 1, kind: 'operator_tests', repository_id: 'repo_0123456789abcdef', collected_at: '2026-10-27T09:00:00.000Z',
      run: { id: 41, attempt: 1, head_sha: 'd'.repeat(40), created_at: '2026-10-27T03:00:00Z', conclusion: 'failure', channel: 'daily_full' },
      projection: { state: 'ok', files: [file('both', [CAP, OTHER]), file('pass', [CAP]), file('skip', [CAP]), file('missing', [CAP])] },
      results: { state: 'ok', files: [
        { file: 'tests/both.test.ts', duration_ms: 3, cases: cases('passed', 'failed') },
        { file: 'tests/pass.test.ts', duration_ms: 1, cases: cases('passed', 'skipped') },
        { file: 'tests/skip.test.ts', duration_ms: 1, cases: cases('skipped') },
      ] },
      repairs: { state: 'unavailable', reason: 'repairs_unavailable' },
    };
    const nodes = projected().nodes;
    const run = { id: 41, head_sha: 'd'.repeat(40), created_at: '2026-10-27T03:00:00Z' };
    expect(projectTestCoverage(nodes, { state: 'ready', snapshot })).toEqual({ state: 'ok', run, results: 'ok', capabilities: [
      { id: CAP, files: 4, passed: 1, failed: 1, skipped: 1, no_result: 1 }, { id: OTHER, files: 1, passed: 0, failed: 1, skipped: 0, no_result: 0 }] });
    // Without JUnit reports no file counts as passed.
    expect(projectTestCoverage(nodes, { state: 'ready', snapshot: { ...snapshot, results: { state: 'unavailable', reason: 'junit_missing' } } })).toEqual({ state: 'ok', run, results: 'junit_missing', capabilities: [
      { id: CAP, files: 4, passed: 0, failed: 0, skipped: 0, no_result: 4 }, { id: OTHER, files: 1, passed: 0, failed: 0, skipped: 0, no_result: 1 }] });
    expect(projectTestCoverage(nodes, { state: 'ready', snapshot: { ...snapshot, projection: { state: 'ok', files: [file('part', [PART])] } } })).toEqual({ state: 'unavailable', reason: 'tests_model_mismatch' });
    expect(projectTestCoverage(nodes, { state: 'ready', snapshot: { ...snapshot, projection: { state: 'unavailable', reason: 'projection_missing' } } })).toEqual({ state: 'unavailable', reason: 'projection_missing' });
    expect(projectTestCoverage(nodes, { state: 'unavailable', reason: 'no_daily_run' })).toEqual({ state: 'unavailable', reason: 'no_daily_run' });
    expect(withTestCoverage(projected(), { state: 'ready', snapshot }).layers.tests.state).toBe('ok');
  });

  test('PR impact carries archctx\'s answer for each open PR; a PR with no head, no complete list or an archctx refusal keeps its reason', () => {
    expect(projected().layers.pull_requests).toEqual(layers.pull_requests);
    const prs = layers.pull_requests.state === 'ok' ? layers.pull_requests : null;
    // A PR answer that names a node the map lacks drops only that PR to `archctx_failed`.
    const unknown = projectArchitectureMap({ ...input, sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'model_worktree_dirty' },
      layers: { ...layers, pull_requests: { ...prs!, pull_requests: prs!.pull_requests.map(pr => (pr.number === 7 ? { ...pr, impact: { state: 'ok', ...prImpact, nodes: [{ id: 'capability.gone.node', files: 1 }] } } : pr)) } } });
    expect(unknown.layers.pull_requests.state === 'ok' && unknown.layers.pull_requests.pull_requests.map(pr => [pr.number, pr.impact.state === 'unavailable' ? pr.impact.reason : 'ok']))
      .toEqual([[7, 'archctx_failed'], [8, 'files_truncated'], [9, 'head_missing'], [10, 'archctx_error']]);
    expect(unknown.layers.changes.state).toBe('ok');
    // A valid PR answer with a path that the public-path guard refuses keeps its own reason.
    const notPublic = projectArchitectureMap({ ...input, sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'model_worktree_dirty' },
      layers: { ...layers, pull_requests: { ...prs!, pull_requests: prs!.pull_requests.map(pr => (pr.number === 7
        ? { ...pr, impact: { state: 'ok', ...prImpact, paths: [...prImpact.paths, { path: 'app/(marketing)/page.tsx', added: null, deleted: null, owners: [], reason_codes: [] }], unowned_paths: [...prImpact.unowned_paths, 'app/(marketing)/page.tsx'] } }
        : pr)) } } });
    expect(notPublic.layers.pull_requests.state === 'ok' && notPublic.layers.pull_requests.pull_requests.map(pr => [pr.number, pr.impact.state === 'unavailable' ? pr.impact.reason : 'ok']))
      .toEqual([[7, 'path_not_public'], [8, 'files_truncated'], [9, 'head_missing'], [10, 'archctx_error']]);
  });

  test('the PR source takes only open PRs of a repository whose GitHub read is ok, and masks private paths in titles', () => {
    const REPO = 'repo_0123456789abcdef';
    const at = '2026-10-27T08:59:00.000Z';
    const pull = (number: number, state: 'open' | 'merged', title = `PR ${number}`) => ({
      number, title, url: `https://github.com/acme/widgets/pull/${number}`, state, is_draft: false, base_branch: 'main', merge_state: 'BLOCKED',
      ci: state === 'open' ? 'pending' as const : null, review: 'none' as const, updated_at: at, merged_at: state === 'merged' ? at : null, closed_at: state === 'merged' ? at : null,
      head_sha: state === 'open' ? 'a'.repeat(40) : null, changed_files: state === 'open' ? { state: 'ok' as const, paths: ['src/store.ts'] } : null,
    });
    const item = (repositoryId: string, branch: string, pr: ReturnType<typeof pull>) => ({
      id: `${repositoryId}:${branch}`, repository_id: repositoryId, branch, title: pr.title, column: 'verifying' as const, hidden: null,
      column_since: at, worktrees: [], pull_request: pr,
    });
    const snapshot = (github: 'ok' | 'unavailable'): DevActivitySnapshotV2 => ({
      projection_version: 'repo-harness.dev-activity.v2', status: 'ready', collected_at: at, unreadable_registrations: 0, attention: [],
      repositories: [{ repository_id: REPO, display_name: 'widgets', github: 'acme/widgets', default_branch: 'main',
        sources: [{ kind: 'github', status: github, reason: github === 'ok' ? null : 'gh_failed', observed_at: at }] }],
      items: [item(REPO, 'feat/b', pull(12, 'open', 'Read /Users/someone/notes')), item(REPO, 'feat/a', pull(11, 'open')), item(REPO, 'feat/old', pull(10, 'merged')),
        item('repo_fedcba9876543210', 'feat/x', pull(13, 'open'))],
    });
    const source = architecturePullRequestsSource(snapshot('ok'), REPO);
    expect(source).toEqual({ state: 'ok', observed_at: at, pull_requests: [
      { number: 11, title: 'PR 11', url: 'https://github.com/acme/widgets/pull/11', head_sha: 'a'.repeat(40), changed_files: { state: 'ok', paths: ['src/store.ts'] } },
      { number: 12, title: 'Read [private path]', url: 'https://github.com/acme/widgets/pull/12', head_sha: 'a'.repeat(40), changed_files: { state: 'ok', paths: ['src/store.ts'] } },
    ] });
    expect(decodeArchitecturePullRequestsSource(JSON.parse(JSON.stringify(source)))).toEqual(source);
    expect(architecturePullRequestsSource(snapshot('unavailable'), REPO)).toEqual({ state: 'unavailable', reason: 'dev_activity_unavailable' });
    expect(architecturePullRequestsSource({ ...snapshot('ok'), collected_at: null }, REPO)).toEqual({ state: 'unavailable', reason: 'dev_activity_pending' });
    expect(architecturePullRequestsSource(snapshot('ok'), 'repo_1111111111111111')).toEqual({ state: 'unavailable', reason: 'dev_activity_unavailable' });
    const bad = JSON.parse(JSON.stringify(source));
    bad.pull_requests[0].changed_files.paths = ['/Users/someone/repo/src/store.ts'];
    expect(() => decodeArchitecturePullRequestsSource(bad)).toThrow('architecture_pull_requests_invalid');
  });

  test('the decoder refuses layer facts that name unknown nodes, private or escaping paths, or inconsistent counts', () => {
    const map = JSON.parse(JSON.stringify(projected()));
    map.layers.tests = { state: 'ok', run: { id: 41, head_sha: 'd'.repeat(40), created_at: '2026-10-27T03:00:00Z' }, results: 'ok', capabilities: [{ id: CAP, files: 2, passed: 1, failed: 1, skipped: 0, no_result: 0 }] };
    expect(decodeArchitectureMap(map)).toEqual(map);
    const refused = (change: (copy: typeof map) => void) => {
      const copy = JSON.parse(JSON.stringify(map));
      change(copy);
      expect(() => decodeArchitectureMap(copy)).toThrow('architecture_map_invalid');
    };
    refused(copy => { copy.layers.extra = { state: 'unavailable', reason: 'tests_pending' }; });
    refused(copy => { copy.layers.changes.nodes[0].id = 'capability.gone.node'; });
    refused(copy => { copy.layers.changes.unowned_paths = []; });
    refused(copy => { copy.layers.changes.model[2].change = 'removed'; });
    refused(copy => { copy.layers.changes.model[3].id = 'relation.gone'; });
    refused(copy => { copy.layers.changes.model[0].kind = 'decisions'; });
    refused(copy => { copy.layers.changes.paths[0].path = '/Users/someone/repo/README.md'; });
    refused(copy => { copy.layers.changes.paths[1].reason_codes = ['Binary Diff']; });
    refused(copy => { copy.layers.changes.flow_steps.reason_codes = ['impact-truncated']; });
    refused(copy => { copy.layers.changes.dependents[0].relations = []; });
    refused(copy => { delete copy.layers.changes.truncated.paths; });
    refused(copy => { copy.layers.violations.debt.items[0].paths = ['/Users/someone/repo/src/orphan.ts']; });
    refused(copy => { copy.layers.violations.debt.items[0].paths = ['src/../../outside.ts']; });
    refused(copy => { copy.layers.violations.debt.items[0].kind = 'undeclared-dependency'; });
    refused(copy => { copy.layers.violations.debt.items[0].message = 'Leak /Users/someone/secret'; });
    refused(copy => { copy.layers.violations.debt.items[0].extra = 'bad'; });
    refused(copy => { copy.layers.violations.flows.unprovable[0].id = PART; });
    refused(copy => { copy.layers.violations.flows = { state: 'unavailable', reason: 'archctx_error', code: 'schema invalid', reason_code: null }; });
    refused(copy => { copy.layers.violations.flows = { state: 'unavailable', reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'Not_Kebab' }; });
    refused(copy => { copy.layers.violations.layer_direction = { state: 'unavailable', reason: 'layer_order_not_released' }; });
    refused(copy => { copy.layers.violations.debt.items[1].nodes = [CAP, CAP]; });
    refused(copy => { delete copy.layers.violations.layer_direction; });
    refused(copy => { delete copy.layers.changes.flow_steps; });
    refused(copy => { copy.layers.violations.anchors.nodes[0].id = 'capability.gone.node'; });
    // Commits: a full sha once each, a single public subject line, and the owners that `paths` admits.
    refused(copy => { copy.layers.changes.commits[1].sha = copy.layers.changes.commits[0].sha; });
    refused(copy => { copy.layers.changes.commits[0].sha = 'd'.repeat(7); });
    refused(copy => { copy.layers.changes.commits[0].nodes = ['capability.gone.node']; });
    refused(copy => { copy.layers.changes.commits[0].nodes = [PART, PART]; });
    refused(copy => { copy.layers.changes.commits[0].subject = 'Read /Users/someone/notes'; });
    refused(copy => { copy.layers.changes.commits[0].subject = 'Two\nlines'; });
    refused(copy => { copy.layers.changes.commits = 2; });
    // Anchor findings: a non-empty list, archctx's token shape, a public path, a positive line and public citation text.
    refused(copy => { copy.layers.violations.anchors.nodes[0].findings = []; });
    refused(copy => { copy.layers.violations.anchors.nodes[0].findings = 2; });
    refused(copy => { copy.layers.violations.anchors.nodes[0].findings[0].kind = 'Line Moved'; });
    refused(copy => { copy.layers.violations.anchors.nodes[0].findings[0].origin = 'document-region'; });
    refused(copy => { copy.layers.violations.anchors.nodes[0].findings[0].path = '/Users/someone/repo/docs/ledger.md'; });
    refused(copy => { copy.layers.violations.anchors.nodes[0].findings[0].line = 0; });
    refused(copy => { copy.layers.violations.anchors.nodes[0].findings[0].citation = ''; });
    refused(copy => { copy.layers.violations.anchors.nodes[0].findings[0].citation = 'See /Users/someone/notes'; });
    refused(copy => { copy.layers.violations.dependencies.edges[0].target = OTHER; });
    refused(copy => { copy.layers.tests.capabilities[0].files = 3; });
    refused(copy => { copy.layers.tests.capabilities[0].id = PART; });
    refused(copy => { copy.layers.pull_requests = { state: 'ok', pulls: [] }; });
    refused(copy => { copy.layers.pull_requests.pull_requests[1].number = 7; });
    refused(copy => { copy.layers.pull_requests.pull_requests[0].head_sha = null; });
    refused(copy => { copy.layers.pull_requests.pull_requests[1].head_sha = null; });
    refused(copy => { copy.layers.pull_requests.pull_requests[0].impact.nodes[0].id = 'capability.gone.node'; });
    refused(copy => { copy.layers.pull_requests.pull_requests[0].impact.unowned_paths = ['src/store.ts']; });
    refused(copy => { copy.layers.pull_requests.pull_requests[0].impact.dependents[0].touched = 'capability.gone.node'; });
    refused(copy => { copy.layers.pull_requests.pull_requests[3].impact.code = 'not a code'; });
    refused(copy => { copy.layers.pull_requests.pull_requests[0].title = 'Fix /Users/someone/secret'; });
    refused(copy => { copy.layers.pull_requests.pull_requests[0].url = 'https://example.invalid/pull/7'; });
    refused(copy => { copy.layers.pull_requests.flow_steps = { state: 'unavailable', reason: 'change_impact_not_exported' }; });
    refused(copy => { copy.layers.decisions = { state: 'unavailable', reason: 'code_facts_unavailable' }; });
    refused(copy => { copy.layers.decisions.items[0].applies_to = ['capability.gone.node']; });
    refused(copy => { copy.layers.decisions.items[1].id = copy.layers.decisions.items[0].id; });
    refused(copy => { copy.layers.decisions.items[0].title = 'Read /Users/someone/secret'; });
    refused(copy => { copy.layers.decisions.items[0].path = '/Users/someone/repo/docs/adr/ADR-0001-ledger.md'; });
    refused(copy => { copy.schema_version = 'repo-harness.architecture-map.v2'; });
    refused(copy => { copy.schema_version = 'repo-harness.architecture-map.v3'; });
    refused(copy => { copy.schema_version = 'repo-harness.architecture-map.v4'; });
    refused(copy => { copy.schema_version = 'repo-harness.architecture-map.v5'; });
    refused(copy => { copy.schema_version = 'repo-harness.architecture-map.v6'; });
    refused(copy => { copy.schema_version = 'repo-harness.architecture-map.v7'; });
    refused(copy => { copy.layers.violations.layer_direction = { state: 'unavailable', reason: 'layer_direction_not_read' }; });
  });

  test('flows, their declared code and archctx\'s step proofs pass through by id and selector, and the decoder refuses a flow that names what the map lacks', () => {
    const map = projected();
    expect(map.flows.map(entry => entry.id)).toEqual([FLOW, 'flow.review.gate']);
    expect(map.flows[0]).toEqual(flows[1]);
    expect(map.flow_evidence).toEqual(flowEvidence);
    const copy = JSON.parse(JSON.stringify(map));
    expect(decodeArchitectureMap(copy)).toEqual(map);
    const refused = (change: (value: typeof copy) => void) => {
      const value = JSON.parse(JSON.stringify(copy));
      change(value);
      expect(() => decodeArchitectureMap(value)).toThrow('architecture_map_invalid');
    };
    refused(value => { delete value.flows; });
    refused(value => { value.flows[0].participants[1].node = 'component.pipeline.ghost'; });
    refused(value => { value.flows[0].participants.push(value.flows[0].participants[0]); });
    refused(value => { value.flows[0].steps[0].to = 'ghost'; });
    refused(value => { value.flows[0].outcomes[1].steps[0].from = 'ghost'; });
    refused(value => { value.flows[0].outcomes[0].terminal.participant = 'ghost'; });
    refused(value => { value.flows[0].outcomes[0].kind = 'partial'; });
    refused(value => { value.flows[0].outcomes.push(value.flows[0].outcomes[0]); });
    refused(value => { value.flows[0].steps.push(value.flows[0].steps[0]); });
    refused(value => { value.flows[0].capability = PART; });
    refused(value => { value.flows[1].id = FLOW; });
    refused(value => { value.flows[1].participants = []; });
    // archctx's flow schema requires a participant and a main step in each required flow.
    refused(value => { Object.assign(value.flows[0], { participants: [], steps: [], outcomes: [] }); });
    refused(value => { value.flows[0].steps = []; });
    refused(value => { value.flows[0].steps[0].label = 'Write /Users/someone/ledger.db'; });
    refused(value => { value.flows[0].steps[0].evidence.extra = 'x'; });
    // Declared code: once per selector, for a selector a step names, from a node of the map, at a public path or null.
    refused(value => { value.flow_evidence.push(value.flow_evidence[0]); });
    refused(value => { value.flow_evidence[0].sink = 'sink.pipeline.other'; });
    refused(value => { value.flow_evidence[0].node = 'capability.gone.node'; });
    refused(value => { value.flow_evidence[0].source_path = '/Users/someone/repo/src/ledger.ts'; });
    refused(value => { value.flow_evidence[0].sink_path = 'app/[slug]/page.tsx'; });
    expect(decodeArchitectureMap({ ...copy, flow_evidence: copy.flow_evidence.map((entry: ArchitectureFlowEvidenceV1) => ({ ...entry, source_path: null, sink_path: null })) }).flow_evidence[0]?.source_path).toBeNull();
    // archctx's status is an opaque token; each proof names a step selector once.
    refused(value => { value.layers.violations.flows.evidence[0].status = 'Proven'; });
    refused(value => { value.layers.violations.flows.evidence.push(value.layers.violations.flows.evidence[0]); });
    refused(value => { value.layers.violations.flows.evidence[0].entrypoint = 'entrypoint.pipeline.other'; });
    refused(value => { value.flow_evidence.pop(); });
    refused(value => { delete value.layers.violations.flows.evidence[0].call_sites; });
    refused(value => { value.layers.violations.flows.evidence[0].call_sites[0].path = '/Users/someone/src/ledger.ts'; });
    refused(value => { value.layers.violations.flows.evidence[0].call_sites[0].path = '../ledger.ts'; });
    refused(value => { delete value.layers.violations.flows.evidence[0].call_sites[0].line; });
    refused(value => { value.layers.violations.flows.evidence[0].call_sites[0].line = -1; });
    // A flow change names a flow of the map, and a step that today's change reaches is a step of that flow.
    refused(value => { value.layers.changes.model[0].change = 'removed'; });
    refused(value => { value.layers.changes.flow_steps.items[0].step = 'ghost'; });
    refused(value => { value.layers.changes.flow_steps.items[0].outcome = 'stored'; });
    expect(decodeArchitectureMap({ ...copy, layers: { ...copy.layers, changes: { ...copy.layers.changes,
      flow_steps: { status: 'known', reason_codes: [], items: [{ flow: FLOW, step: 'deny', outcome: 'refused', reason_codes: [] }] } } } }).layers.changes.state).toBe('ok');
  });

  test('the decoder refuses a proof whose step selector has no declared evidence', () => {
    const map = JSON.parse(JSON.stringify(projected()));
    map.flow_evidence = [];
    expect(() => decodeArchitectureMap(map)).toThrow('architecture_map_invalid');
  });

  test('an impact answer that names a flow step the model lacks drops only that layer or that PR', () => {
    const changes = layers.changes.state === 'ok' ? layers.changes : null;
    const prs = layers.pull_requests.state === 'ok' ? layers.pull_requests : null;
    const ghost = { status: 'known' as const, reason_codes: [], items: [{ flow: FLOW, step: 'ghost', outcome: null, reason_codes: [] }] };
    const map = projectArchitectureMap({
      ...input, sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'model_worktree_dirty' },
      layers: { ...layers, changes: { ...changes!, flow_steps: ghost },
        pull_requests: { ...prs!, pull_requests: prs!.pull_requests.map(pr => (pr.number === 7 ? { ...pr, impact: { state: 'ok', ...prImpact, flow_steps: ghost } } : pr)) } },
    });
    expect(map.layers.changes).toEqual({ state: 'unavailable', reason: 'archctx_failed' });
    expect(map.layers.pull_requests.state === 'ok' && map.layers.pull_requests.pull_requests.map(pr => pr.impact.state === 'unavailable' ? pr.impact.reason : 'ok'))
      .toEqual(['archctx_failed', 'files_truncated', 'head_missing', 'archctx_error']);
    expect(map.flows.length).toBe(2);
  });

  test('a flows check report keeps archctx\'s status for each selector a flow step names', () => {
    const selector = (entrypointId: string, sourceSymbol: string, sinkId: string, status: string, flowSteps: { flowId: string; stepId: string }[]) => ({
      nodeId: CAP, entrypointId, sourcePath: 'src/ledger.ts', sourceSymbol, sinkId, sinkPath: 'src/store.ts', sinkSymbol: 'put', status,
      callSites: status === 'proven' ? [{ path: 'src/ledger.ts', line: 17 }, { path: 'src/ledger.ts' }] : [],
      referenceSites: [], rejectedBuiltinCallSites: [], flowSteps,
    });
    const report = (fields: Record<string, unknown> = {}) => decodeFlowSelectorCheck({
      schemaVersion: 'archcontext.flow-selector-check/v2', ok: false, codeFacts: { availability: 'ready', version: '1.6.4' },
      summary: { selectors: 3, proven: 1, unproven: 2, usedUnproven: 1 },
      selectors: [
        selector(WRITE.entrypoint, WRITE.source_symbol, WRITE.sink, 'proven', [{ flowId: FLOW, stepId: 'store' }]),
        selector(DENY.entrypoint, DENY.source_symbol, DENY.sink, 'no-direct-call', [{ flowId: FLOW, stepId: 'deny' }]),
        selector('entrypoint.pipeline.read', 'read', 'sink.pipeline.store', 'only-references', []),
      ],
      capabilities: [{ capabilityId: CAP, p2Status: 'unprovable', diagnostics: [{ code: 'flow-step-unproven', flowId: FLOW, stepId: 'deny', detail: 'No direct call.' }] }],
      ...fields,
    });
    const steps = new Set([WRITE, DENY].map(entry => `${entry.entrypoint}\0${entry.source_symbol}\0${entry.sink}`));
    expect(flowProofSection(report(), new Set([CAP]), steps, steps)).toEqual({
      state: 'ok', selectors: 3, proven: 1, unproven: 2, used_unproven: 1, unprovable: [{ id: CAP, diagnostics: 1 }],
      evidence: [{ ...WRITE, status: 'proven', call_sites: [{ path: 'src/ledger.ts', line: 17 }, { path: 'src/ledger.ts', line: null }] }, { ...DENY, status: 'no-direct-call', call_sites: [] }],
    });
    const failed = { state: 'unavailable', reason: 'archctx_failed' } as const;
    expect(flowProofSection(report(), new Set([OTHER]), steps, steps)).toEqual(failed);
    expect(flowProofSection(report(), new Set([CAP]), steps, new Set([flowSelectorKey(WRITE)]))).toEqual(failed);
    const twice = report();
    expect(flowProofSection({ ...twice, selectors: [...twice.selectors, twice.selectors[0]!] }, new Set([CAP]), steps, steps)).toEqual(failed);
    expect(flowProofSection(report({ codeFacts: { availability: 'unavailable', version: '1.6.4' } }), new Set([CAP]), steps, steps)).toEqual({ state: 'unavailable', reason: 'code_facts_unavailable' });
    const unsafe = report();
    unsafe.selectors[0]!.callSites = [{ path: '/Users/someone/src/ledger.ts', line: 17 }, { path: '../ledger.ts' }, { path: 'src/ledger.ts', line: 19 }];
    const withheld = flowProofSection(decodeFlowSelectorCheck(unsafe), new Set([CAP]), steps, steps);
    expect(withheld.state === 'ok' && withheld.evidence[0]?.call_sites).toEqual([{ path: 'src/ledger.ts', line: 19 }]);
  });

  test('a docs anchors report keeps each stale citation with its origin; an unsafe path is withheld and citation text is masked', () => {
    const symbol = (text: string, fields: object = {}) => ({ text, path: 'src/ledger.ts', symbol: 'put', ...fields });
    const report = decodeDocsAnchorsReport({
      schemaVersion: 'archcontext.docs-anchors/v2', profile: 'repo-harness/v1', codeFacts: { availability: 'ready' },
      summary: { nodes: 2, documents: 1, citations: 5, findings: 3, unchecked: 0, byKind: { 'line-moved': 1, 'line-out-of-range': 0, 'missing-path': 0, 'missing-symbol': 2, 'unknown-selector': 0 } },
      nodes: [
        { nodeId: CAP, documentPath: 'docs/ledger.md', citationCount: 4, unchecked: [], findings: [
          { kind: 'line-moved', origin: { kind: 'document', path: 'docs/ledger.md', line: 12 }, citation: symbol('src/ledger.ts:17 put', { line: 17 }), currentLines: [19] },
          { kind: 'missing-symbol', origin: { kind: 'document', path: 'app/[slug]/notes.md', line: 3 }, citation: symbol('put in /Users/someone/ledger.ts') },
          { kind: 'missing-symbol', origin: { kind: 'node-responsibility', index: 0 }, citation: symbol('`put`') },
        ] },
        { nodeId: OTHER, citationCount: 1, unchecked: [], findings: [] },
      ],
    });
    expect(anchorsSection(report, new Set([CAP, OTHER]))).toEqual({ state: 'ok', citations: 5, nodes: [{ id: CAP, findings: [
      { kind: 'line-moved', origin: 'document', path: 'docs/ledger.md', line: 12, citation: 'src/ledger.ts:17 put' },
      { kind: 'missing-symbol', origin: 'document', path: null, line: 3, citation: 'put in [private path]' },
      { kind: 'missing-symbol', origin: 'node-responsibility', path: null, line: null, citation: '`put`' },
    ] }] });
  });

  test('the layer-direction layer names map nodes in their own layers, and only imports up the layer order', () => {
    const map = JSON.parse(JSON.stringify(projected()));
    // `cli` is above `core`: an import from a `core` node into a `cli` node goes against the order.
    map.nodes.find((entry: ArchitectureMapNodeV1) => entry.id === OTHER).layer = 'cli';
    map.layers.violations.layer_direction = { state: 'ok', imports: 12, edges: [{ source: CAP, target: OTHER, source_layer: 'core', target_layer: 'cli', imports: 2 }] };
    expect(decodeArchitectureMap(map)).toEqual(map);
    const refused = (change: (copy: typeof map) => void) => {
      const copy = JSON.parse(JSON.stringify(map));
      change(copy);
      expect(() => decodeArchitectureMap(copy)).toThrow('architecture_map_invalid');
    };
    refused(copy => { copy.layers.violations.layer_direction.edges[0].target = 'capability.gone.node'; });
    refused(copy => { copy.layers.violations.layer_direction.edges[0].target_layer = 'core'; });
    refused(copy => { copy.layers.violations.layer_direction.edges[0].source_layer = 'cli'; });
    refused(copy => { copy.layers.violations.layer_direction.edges[0] = { source: OTHER, target: CAP, source_layer: 'cli', target_layer: 'core', imports: 2 }; });
    refused(copy => { copy.layers.violations.layer_direction.edges.push(copy.layers.violations.layer_direction.edges[0]); });
    refused(copy => { copy.layers.violations.layer_direction.edges[0].imports = 0; });
    refused(copy => { copy.layer_order = { state: 'unavailable', reason: 'model_layers_undeclared' }; });
    // A model with no ordered layers, or no layer-direction constraint, is a fixed note, not a failed read.
    for (const reason of ['model_layers_undeclared', 'layer_direction_undeclared', 'layer_endpoint_unclassified'] as const) {
      expect(decodeArchitectureMap({ ...map, layers: { ...map.layers, violations: { ...map.layers.violations, layer_direction: { state: 'unavailable', reason } } } })
        .layers.violations.layer_direction).toEqual({ state: 'unavailable', reason });
    }
  });

  test('a constraints check report becomes one edge per owner pair for the layer-direction constraints only', () => {
    const LAYER = 'constraint.architecture.layer-direction';
    const violation = (fromPath: string, constraintId = LAYER) => ({
      constraintId, fromPath, toPath: 'src/cli/index.ts', fromNode: CAP, toNode: OTHER, fromLayer: 'core', toLayer: 'cli', severity: 'warning' as const,
    });
    const report = (fields: Record<string, unknown> = {}) => decodeConstraintEvaluation(JSON.parse(JSON.stringify({
      schemaVersion: 'archcontext.dependency-constraint-evaluation/v1', status: 'violated', coverage: 'complete', reasonCodes: [], warnings: [],
      constraintIds: [LAYER, 'constraint.architecture.no-ui'], importEdgeCount: 40, unresolvedImports: [],
      violations: [violation('src/core/a.ts'), violation('src/core/b.ts'),
        { ...violation('src/core/c.ts', 'constraint.architecture.no-ui'), fromLayer: undefined, toLayer: undefined }],
      ...fields,
    })));
    const known = new Set([CAP, OTHER, PART]);
    const layered = new Set([LAYER]);
    expect(layerDirectionSection(report(), layered, known)).toEqual({ state: 'ok', imports: 40,
      edges: [{ source: CAP, target: OTHER, source_layer: 'core', target_layer: 'cli', imports: 2 }] });
    const failed = { state: 'unavailable', reason: 'archctx_failed' } as const;
    expect(layerDirectionSection(report({ constraintIds: ['constraint.architecture.no-ui'] }), layered, known)).toEqual(failed);
    expect(layerDirectionSection(report(), layered, new Set([CAP]))).toEqual(failed);
    expect(layerDirectionSection(report({ violations: [{ ...violation('src/core/a.ts'), toLayer: undefined }] }), layered, known)).toEqual(failed);
    // An undetermined answer keeps archctx's cause.
    const undetermined = (reasonCodes: string[]) => layerDirectionSection(report({ status: 'undetermined', coverage: 'partial', reasonCodes, violations: [] }), layered, known);
    expect(undetermined(['layer-endpoint-unclassified'])).toEqual({ state: 'unavailable', reason: 'layer_endpoint_unclassified' });
    expect(undetermined(['code-facts-stale'])).toEqual({ state: 'unavailable', reason: 'code_facts_unavailable' });
    expect(undetermined(['unresolved-import'])).toEqual({ state: 'unavailable', reason: 'code_facts_incomplete' });
    expect(() => report({ status: 'unknown' })).toThrow('constraints check report invalid: $.status');
    expect(() => report({ reasonCodes: ['not-a-code'] })).toThrow('constraints check report invalid: $.reasonCodes[0]');
    expect(() => report({ unresolvedImports: [{ from: 'src/core/a.ts' }] })).toThrow('constraints check report invalid: $.unresolvedImports[0].specifier');
  });

  test('a checkout or edit during a cycle drops PR impact when the model moved and each violation check when the tree moved', () => {
    const commit = 'c'.repeat(40);
    const clean = { head: commit, ref: { name: 'main' }, modelClean: true, treeClean: true };
    // Today's changes read only commits, so the recheck does not take them.
    const read = { pull_requests: layers.pull_requests, violations: layers.violations };
    const changed = { state: 'unavailable', reason: 'checkout_changed' } as const;
    // Flow proofs and the layer-direction check read the CodeGraph index like the other checks.
    const allChanged = { debt: changed, flows: changed, anchors: changed, dependencies: changed, layer_direction: changed };
    expect(recheckLayers(commit, clean, clean, read)).toEqual(read);
    expect(recheckLayers(commit, clean, { ...clean, head: 'd'.repeat(40) }, read)).toEqual({ pull_requests: changed, violations: allChanged });
    expect(recheckLayers(commit, clean, { ...clean, treeClean: false }, read)).toEqual({ pull_requests: read.pull_requests, violations: allChanged });
    expect(recheckLayers(commit, clean, { ...clean, modelClean: false, treeClean: false }, read)).toEqual({ pull_requests: changed, violations: allChanged });
    expect(localMidnight(new Date(2026, 9, 27, 18, 30))).toBe(new Date(2026, 9, 27).toISOString());
  });

  const dated = (date: string, step: () => void) => {
    process.env.GIT_AUTHOR_DATE = date;
    process.env.GIT_COMMITTER_DATE = date;
    try { step(); } finally { delete process.env.GIT_AUTHOR_DATE; delete process.env.GIT_COMMITTER_DATE; }
  };
  /** Moves the fixture's only commit before today's window, so it is the base of today's changes. */
  const baseBeforeToday = (root: string) => {
    dated('2026-10-20T00:00:00Z', () => fixtureGit(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--amend', '--no-edit', '--quiet']));
    return fixtureGit(root, ['rev-parse', 'HEAD']);
  };

  test('the worker reads today\'s first-parent changes and each open PR\'s impact from archctx impact', () => {
    const root = realpathSync(moduleRepository());
    try {
      const base = baseBeforeToday(root);
      let today = '';
      dated('2026-10-27T12:00:00Z', () => {
        fixtureWrite(root, MODULE_NODE, readFileSync(join(root, MODULE_NODE), 'utf8').replace('Read a committed module.', 'Read a module.'));
        fixtureWrite(root, 'src/module/read.ts', 'export const read = () => 2;\nexport const more = 1;\n');
        today = fixtureCommit(root);
      });
      const head = 'a'.repeat(40);
      const source: ArchitecturePullRequestsSource = { state: 'ok', observed_at: '2026-10-27T12:59:00.000Z', pull_requests: [
        { number: 5, title: 'Read more', url: 'https://github.com/acme/module/pull/5', head_sha: head, changed_files: { state: 'ok', paths: ['docs/notes.md', 'src/module/read.ts'] } },
        { number: 6, title: 'Project facts', url: 'https://github.com/acme/module/pull/6', head_sha: 'b'.repeat(40), changed_files: { state: 'ok', paths: ['src/module/core.ts'] } },
        { number: 7, title: 'Invalid path', url: 'https://github.com/acme/module/pull/7', head_sha: 'c'.repeat(40), changed_files: { state: 'ok', paths: ['src\\invalid.ts'] } },
      ] };
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T13:00:00.000Z', '2026-10-27T00:00:00.000Z', source);
      if (!result.ok) throw new Error('worker failed');
      // The batch has no line counts. The owners come from the map commit's model.
      expect(result.snapshot.layers.pull_requests).toEqual({ state: 'ok', observed_at: '2026-10-27T12:59:00.000Z', pull_requests: [
        { number: 5, title: 'Read more', url: 'https://github.com/acme/module/pull/5', head_sha: head, impact: {
          state: 'ok',
          paths: [{ path: 'docs/notes.md', added: null, deleted: null, owners: [], reason_codes: ['paths-only'] },
            { path: 'src/module/read.ts', added: null, deleted: null, owners: [MODULE_ID], reason_codes: ['paths-only'] }],
          unowned_paths: ['docs/notes.md'], nodes: [{ id: MODULE_ID, files: 1 }], dependents: [], dependency_coverage: 'complete',
          flow_steps: { status: 'unknown', reason_codes: ['line-impact-unavailable', 'ref-code-facts-unavailable'], items: null }, truncated: whole,
        } },
        { number: 6, title: 'Project facts', url: 'https://github.com/acme/module/pull/6', head_sha: 'b'.repeat(40), impact: {
          state: 'ok', paths: [{ path: 'src/module/core.ts', added: null, deleted: null, owners: [MODULE_ID], reason_codes: ['paths-only'] }],
          unowned_paths: [], nodes: [{ id: MODULE_ID, files: 1 }], dependents: [], dependency_coverage: 'complete',
          flow_steps: { status: 'unknown', reason_codes: ['line-impact-unavailable', 'ref-code-facts-unavailable'], items: null }, truncated: whole,
        } },
        { number: 7, title: 'Invalid path', url: 'https://github.com/acme/module/pull/7', head_sha: 'c'.repeat(40), impact: { state: 'unavailable', reason: 'files_invalid' } },
      ] });
      // The model file is not in any node's footprint; archctx 0.20.0 extracts ref code facts directly from git blobs, so flow steps are known even without a seeded index.
      expect(result.snapshot.layers.changes).toEqual({
        state: 'ok', since: '2026-10-27T00:00:00.000Z', base, commits: [{ sha: today, subject: 'Fixture', nodes: [MODULE_ID] }],
        model: [{ kind: 'nodes', id: MODULE_ID, change: 'changed', fields: ['summary'] }],
        paths: [{ path: MODULE_NODE, added: 1, deleted: 1, owners: [], reason_codes: [] },
          { path: 'src/module/read.ts', added: 2, deleted: 1, owners: [MODULE_ID], reason_codes: [] }],
        unowned_paths: [MODULE_NODE], nodes: [{ id: MODULE_ID, files: 1 }], dependents: [], dependency_coverage: 'complete',
        flow_steps: {
          status: 'known',
          reason_codes: [],
          items: [
            { flow: 'flow.module.primary', step: 'read', outcome: null, reason_codes: ['head-lines-changed', 'base-lines-deleted'] },
            { flow: 'flow.module.primary', step: 'read', outcome: 'error', reason_codes: ['head-lines-changed', 'base-lines-deleted'] },
            { flow: 'flow.module.primary', step: 'read', outcome: 'success', reason_codes: ['head-lines-changed', 'base-lines-deleted'] },
          ],
        },
        truncated: whole,
      });
      // The fixture has no seeded code-facts index: each check that reads it says so; nothing is filled in, and no check syncs an index.
      expect(result.snapshot.layers.violations.anchors).toEqual({ state: 'unavailable', reason: 'code_facts_unavailable' });
      expect(result.snapshot.layers.violations.flows).toEqual({ state: 'unavailable', reason: 'code_facts_unavailable' });
      expect(result.snapshot.layers.violations.dependencies).toEqual({ state: 'unavailable', reason: 'code_facts_unavailable' });
      // A newer commit leads the list; its subject is masked like model prose, and a path that `paths` does not own names no node.
      dated('2026-10-27T12:30:00Z', () => {
        fixtureWrite(root, 'docs/notes.md', 'Notes.\n');
        fixtureGit(root, ['add', '.']);
        fixtureGit(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Note /Users/someone/plan']);
      });
      const later = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T13:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      expect(later.ok && later.snapshot.layers.changes.state === 'ok' && later.snapshot.layers.changes.commits).toEqual([
        { sha: fixtureGit(root, ['rev-parse', 'HEAD']), subject: 'Note [private path]', nodes: [] }, { sha: today, subject: 'Fixture', nodes: [MODULE_ID] }]);
      // A window that holds the whole history has no base commit.
      const all = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T13:00:00.000Z', '2026-10-19T00:00:00.000Z', pending);
      expect(all.ok && all.snapshot.layers.changes).toEqual({ state: 'unavailable', reason: 'history_starts_today' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the real batch decodes successes and typed overflow and refuses unbound results', () => {
    const root = realpathSync(moduleRepository());
    try {
      const commit = fixtureGit(root, ['rev-parse', 'HEAD']);
      const large = (prefix: string) => Array.from({ length: 1000 }, (_, index) => `${prefix}/${'界'.repeat(950)}/${index}.txt`);
      const items = [
        { id: 'pr-11', paths: large('first') },
        { id: 'pr-12', paths: large('second') },
        { id: 'pr-13', paths: ['src/module/read.ts'] },
      ];
      const calls: string[][] = [];
      let wire = '';
      const run: RunArchctxProcess = (binary, args, options) => {
        calls.push([...args]);
        const result = spawnSync(resolveCompatibleNodeRuntime(options.env), [binary, ...args], {
          cwd: options.cwd, env: options.env, timeout: options.timeoutMs, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
        });
        wire = result.stdout;
        return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
      };
      const batch = readArchitectureImpactBatch(root, items, commit, { run });
      expect(calls).toEqual([['impact', '--batch-file', expect.any(String), '--json']]);
      expect(batch.get('pr-11')).toMatchObject({ impact: { head: { source: 'worktree', headSha: commit } } });
      expect(batch.get('pr-12')).toEqual({ id: 'pr-12', status: 'unavailable', reasonCode: 'batch-response-bytes' });
      expect(batch.get('pr-13')).toMatchObject({ impact: { changedPaths: [{ path: 'src/module/read.ts' }] } });

      for (const [alter, message] of [
        [(rows: Array<{ id: string }>) => { rows[0]!.id = 'pr-99'; }, 'unexpected or duplicate ID'],
        [(rows: Array<{ id: string }>) => { rows[1]!.id = 'pr-11'; }, 'unexpected or duplicate ID'],
        [(rows: Array<{ id: string }>) => { rows.pop(); }, 'omitted a requested ID'],
      ] as const) {
        const envelope = JSON.parse(wire);
        alter(envelope.data.items);
        expect(() => readArchitectureImpactBatch(root, items, commit, {
          run: () => ({ status: 0, signal: null, stdout: JSON.stringify(envelope), stderr: '' }),
        })).toThrow(message);
      }
      expect(() => readArchitectureImpactBatch(root, items, '0'.repeat(40), {
        run: () => ({ status: 0, signal: null, stdout: wire, stderr: '' }),
      })).toThrow('snapshot mismatch');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a PR impact deadline leaves the other map layers intact', () => {
    const root = realpathSync(moduleRepository());
    try {
      baseBeforeToday(root);
      const source: ArchitecturePullRequestsSource = {
        state: 'ok', observed_at: '2026-10-27T12:59:00.000Z',
        pull_requests: Array.from({ length: 3 }, (_, index) => ({
          number: index + 1, title: 'Read more', url: `https://github.com/acme/module/pull/${index + 1}`,
          head_sha: 'a'.repeat(40), changed_files: { state: 'ok', paths: ['src/module/read.ts'] },
        })),
      };
      const baseline = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T13:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      const bounded = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T13:00:00.000Z', '2026-10-27T00:00:00.000Z', source, 1);
      if (!baseline.ok || !bounded.ok) throw new Error('worker failed');
      const pulls = bounded.snapshot.layers.pull_requests;
      expect(pulls.state === 'ok' && pulls.pull_requests.map(pr => pr.impact)).toEqual(
        source.pull_requests.map(() => ({ state: 'unavailable', reason: 'archctx_failed' })),
      );
      expect(decodeArchitectureMap(bounded.snapshot)).toEqual(bounded.snapshot);
      expect({ ...bounded.snapshot, layers: { ...bounded.snapshot.layers, pull_requests: baseline.snapshot.layers.pull_requests } }).toEqual(baseline.snapshot);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('an archctx refusal of the base commit leaves today\'s changes without data and keeps archctx\'s codes; the map stays', () => {
    const root = realpathSync(moduleRepository());
    try {
      // The base commit holds a node that fails the model schema; today's commit removes it.
      const broken = '.archcontext/model/nodes/component.module.broken.yaml';
      fixtureWrite(root, broken, fixtureYaml({ schemaVersion: 'archcontext.node/v2', id: 'component.module.broken' }));
      fixtureGit(root, ['add', '.']);
      baseBeforeToday(root);
      dated('2026-10-27T12:00:00Z', () => { rmSync(join(root, broken)); fixtureCommit(root); });
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T13:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      if (!result.ok) throw new Error('worker failed');
      expect(result.snapshot.layers.changes).toEqual({ state: 'unavailable', reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'native-context-model-invalid' });
      expect(result.snapshot.sizes.state).toBe('ok');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('archctx impact stops at 1000 changed paths and the map says which parts it cut', () => {
    const root = realpathSync(moduleRepository());
    try {
      baseBeforeToday(root);
      dated('2026-10-27T12:00:00Z', () => {
        for (let index = 0; index < 1001; index++) fixtureWrite(root, `src/module/generated/file-${String(index).padStart(4, '0')}.ts`, `export const value = ${index};\n`);
        fixtureCommit(root);
      });
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T13:00:00.000Z', '2026-10-27T00:00:00.000Z', pending);
      if (!result.ok || result.snapshot.layers.changes.state !== 'ok') throw new Error('worker failed');
      const { changes } = result.snapshot.layers;
      expect([changes.paths.length, changes.paths.at(-1)?.path, changes.nodes]).toEqual([1000, 'src/module/generated/file-0999.ts', [{ id: MODULE_ID, files: 1000 }]]);
      expect([changes.truncated, changes.dependency_coverage, changes.flow_steps.reason_codes]).toEqual([
        { paths: true, nodes: false, relations: false, flow_steps: false, dependents: false, model: false }, 'partial', ['impact-truncated']]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a committed path that the public-path guard refuses leaves the layer or the PR with its own reason, not archctx\'s', () => {
    const root = realpathSync(moduleRepository());
    try {
      baseBeforeToday(root);
      dated('2026-10-27T12:00:00Z', () => {
        fixtureWrite(root, 'app/(group)/page.tsx', 'export default function Page() { return null; }\n');
        fixtureCommit(root);
      });
      const source: ArchitecturePullRequestsSource = { state: 'ok', observed_at: '2026-10-27T12:59:00.000Z', pull_requests: [
        { number: 6, title: 'Group page', url: 'https://github.com/acme/module/pull/6', head_sha: 'b'.repeat(40), changed_files: { state: 'ok', paths: ['app/(group)/page.tsx'] } }] };
      const result = collectArchitectureMap('repo_0123456789abcdef', root, '2026-10-27T13:00:00.000Z', '2026-10-27T00:00:00.000Z', source);
      if (!result.ok) throw new Error('worker failed');
      expect(result.snapshot.layers.changes).toEqual({ state: 'unavailable', reason: 'path_not_public' });
      const pulls = result.snapshot.layers.pull_requests;
      expect(pulls.state === 'ok' && pulls.pull_requests.map(pr => pr.impact)).toEqual([{ state: 'unavailable', reason: 'path_not_public' }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('ref-impact-batch unavailable items map error refusals and expanded batch reasons and decode cleanly', () => {
    const baseMap = JSON.parse(JSON.stringify(projected()));
    const impacts = [
      ...REF_IMPACT_BATCH_UNAVAILABLE_REASONS.map(reasonCode => pullRequestBatchImpact({ id: reasonCode, status: 'unavailable', reasonCode })),
      pullRequestBatchImpact({
        id: 'err-with-reason',
        status: 'unavailable',
        reasonCode: 'model-invalid',
        error: { code: 'AC_SCHEMA_INVALID', message: 'bad model', severity: 'error', retryable: false, action: 'fix-model', reasonCode: 'native-context-model-invalid' },
      }),
      pullRequestBatchImpact({
        id: 'err-without-reason',
        status: 'unavailable',
        reasonCode: 'worktree-error',
        error: { code: 'AC_GIT_ERROR', message: 'git failed', severity: 'error', retryable: true, action: 'retry' },
      }),
      pullRequestBatchImpact({
        id: 'err-bad-code',
        status: 'unavailable',
        reasonCode: 'path-invalid',
        error: { code: 'not-a-code', message: 'bad', severity: 'error', retryable: false, action: 'fix' },
      }),
    ];
    expect(impacts.slice(0, REF_IMPACT_BATCH_UNAVAILABLE_REASONS.length)).toEqual(
      REF_IMPACT_BATCH_UNAVAILABLE_REASONS.map(reason => ({ state: 'unavailable', reason })),
    );
    expect(impacts.slice(REF_IMPACT_BATCH_UNAVAILABLE_REASONS.length)).toEqual([
      { state: 'unavailable', reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'native-context-model-invalid' },
      { state: 'unavailable', reason: 'archctx_error', code: 'AC_GIT_ERROR', reason_code: 'worktree-error' },
      { state: 'unavailable', reason: 'archctx_failed' },
    ]);
    baseMap.layers.pull_requests = {
      state: 'ok',
      observed_at: '2026-10-27T12:59:00.000Z',
      pull_requests: impacts.map((impact, index) => ({
        number: index + 1,
        title: `PR ${index + 1}`,
        url: `https://github.com/acme/module/pull/${index + 1}`,
        head_sha: 'a'.repeat(40),
        impact,
      })),
    };
    expect(decodeArchitectureMap(baseMap)).toEqual(baseMap);
  });
});

describe('working-tree constraints', () => {
  const RULE = 'constraint.architecture.layer-direction';
  const CORE = 'component.operator.view-projections';
  const EFFECTS = 'component.operator.console-collectors';
  const COMMIT = 'c'.repeat(40);
  const digest = (value: string) => `sha256:${value.repeat(64)}` as const;
  const edge = (fromPath: string): WorktreeConstraintObservation['violations'][number] =>
    ({ constraintId: RULE, fromPath, toPath: 'src/effects/worker.ts', fromNode: CORE, toNode: EFFECTS, fromLayer: 'core', toLayer: 'effects', severity: 'warning' });
  const A = edge('src/core/a.ts'), B = edge('src/core/b.ts');
  const at = (minute: number) => `2026-12-27T09:0${minute}:00.000Z`;
  /** `tree` names the content of the working files; '0' is the clean commit. */
  const observed = (tree: string, minute: number, violations: WorktreeConstraintObservation['violations'], change: Partial<WorktreeConstraintObservation> = {}): WorktreeConstraintObservation => ({
    kind: 'observation', snapshot: { repositoryId: 'repo.0123456789abcdef', workspaceId: 'workspace.0123456789abcdef', headSha: COMMIT, worktreeDigest: digest(tree) },
    rulesDigest: digest('a'), providerVersion: ARCHCTX_REQUIRED_VERSION, treeClean: tree === '0', measuredAt: at(minute),
    status: violations.length > 0 ? 'violated' : 'pass', coverage: 'complete', reasonCodes: [], constraintIds: [RULE], layerDirectionIds: [RULE], violations, otherViolations: 0, ...change,
  });
  const node = (id: string, layer: string): ArchitectureMapNodeV1 =>
    ({ id, kind: 'component', name: id, status: 'active', layer, parent: null, summary: id, domain: null, namespace: null, mount: null });
  const dirty = { state: 'unavailable', reason: 'code_facts_worktree_dirty' } as const;
  const mapOf = (commit: string, layerDirection: ArchitectureMapLayersInput['violations']['layer_direction'] = dirty) => projectArchitectureMap({
    repository_id: 'repo_0123456789abcdef', commit, head_ref: 'main', archctx_version: ARCHCTX_REQUIRED_VERSION, collected_at: at(9),
    nodes: [node(CORE, 'core'), node(EFFECTS, 'effects')], relations: [], flows: [], flow_evidence: [],
    sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: dirty, layer_order: { state: 'ok', layers: ['effects', 'core'] },
    layers: {
      changes: { state: 'unavailable', reason: 'history_starts_today' }, pull_requests: { state: 'unavailable', reason: 'dev_activity_pending' },
      violations: { debt: dirty, flows: dirty, anchors: dirty, dependencies: dirty, layer_direction: layerDirection },
      tests: { state: 'unavailable', reason: 'tests_pending' }, decisions: { state: 'ok', items: [] },
    },
  });
  /** Feeds reads to one checkout in order. Each section must also survive the map's own decoder. */
  const checkout = () => {
    let history: ConstraintHistory | null = null;
    return (read: WorktreeConstraintRead, commit = COMMIT, archctx_version = ARCHCTX_REQUIRED_VERSION): ArchitectureWorktreeConstraintsV1 => {
      const map = { ...mapOf(commit), archctx_version };
      const next = advanceConstraints(history, read, map);
      history = next.history;
      expect(withWorktreeConstraints(map, next.section).layers.worktree_constraints).toEqual(next.section);
      return next.section;
    };
  };
  const changes = (section: ArchitectureWorktreeConstraintsV1) => section.findings.map(entry => [entry.change, entry.from_path, entry.count]);
  const state = (section: ArchitectureWorktreeConstraintsV1) => [section.measurement.state, section.baseline?.measured_at ?? null, constraintVerdict(section)];

  test('clean, edited and reverted: the comparison is by file pair, counts duplicates, and keeps the baseline and its time', () => {
    const read = checkout();
    const clean = read(observed('0', 1, [A]));
    expect([state(clean), changes(clean)]).toEqual([['complete', at(1), 'violated'], [['existing', 'src/core/a.ts', 1]]]);
    const added = read(observed('1', 2, [A, B, A]));
    expect(added.findings[0]).toEqual({ change: 'existing', constraint: RULE, from_path: 'src/core/a.ts', to_path: 'src/effects/worker.ts',
      source: CORE, target: EFFECTS, source_layer: 'core', target_layer: 'effects', severity: 'warning', count: 1 });
    expect(changes(added)).toEqual([['existing', 'src/core/a.ts', 1], ['introduced', 'src/core/a.ts', 1], ['introduced', 'src/core/b.ts', 1]]);
    expect([added.measurement, added.other_violations]).toEqual([{ state: 'complete', workspace: 'workspace.0123456789abcdef', worktree_digest: digest('1'), rules_digest: digest('a'), measured_at: at(2) }, 0]);
    // A second edit of the same paths is a new evaluation; the violation that the edit removed from the commit is resolved here only.
    const moved = read(observed('2', 3, [B]));
    expect([state(moved), changes(moved)]).toEqual([['complete', at(1), 'violated'], [['resolved', 'src/core/a.ts', 1], ['introduced', 'src/core/b.ts', 1]]]);
    const repaired = read(observed('3', 4, []));
    expect([state(repaired), changes(repaired)]).toEqual([['complete', at(1), 'pass'], [['resolved', 'src/core/a.ts', 1]]]);
    const reverted = read(observed('0', 5, [A]));
    expect([state(reverted), changes(reverted)]).toEqual([['complete', at(1), 'violated'], [['existing', 'src/core/a.ts', 1]]]);
  });

  test('a dirty first load shows current violations without a comparison', () => {
    const read = checkout();
    const first = read(observed('1', 1, [B]));
    expect([state(first), changes(first)]).toEqual([['complete', null, 'violated'], [['unmeasured', 'src/core/b.ts', 1]]]);
    expect(state(read(observed('2', 2, [])))).toEqual(['complete', null, 'pass']);
  });

  test('a gap or an incomplete answer never clears a violation, never compares, and never becomes the baseline', () => {
    const read = checkout();
    const partial = { status: 'undetermined', reasonCodes: ['unresolved-import'] } as const;
    // The index attests to this clean tree, but one import resolved to no file.
    expect(state(read(observed('0', 1, [], partial)))).toEqual(['incomplete', null, 'unmeasured']);
    read(observed('0', 2, [A]));
    read(observed('1', 3, [A, B]));
    const both = [['stale', 'src/core/a.ts', 1], ['stale', 'src/core/b.ts', 1]];
    for (const reason of ['inputs_moved', 'model_worktree_dirty', 'timeout'] as const) {
      const gap = read({ kind: 'gap', reason });
      expect([gap.measurement, gap.baseline?.measured_at, changes(gap), constraintVerdict(gap)]).toEqual([{ state: 'unavailable', reason }, at(2), both, 'violated']);
    }
    const unread = read(observed('2', 4, [], { status: 'undetermined', coverage: 'unknown', reasonCodes: ['code-facts-stale'] }));
    expect([state(unread), changes(unread), constraintRecovery(unread)]).toEqual([['incomplete', at(2), 'violated'], both, 'rh arch index seed --json']);
    // An incomplete answer still reports what it saw; the rest stays stale.
    const seen = read(observed('3', 5, [B], { reasonCodes: ['unresolved-import'] }));
    expect([changes(seen), constraintRecovery(seen)]).toEqual([[['stale', 'src/core/a.ts', 1], ['unmeasured', 'src/core/b.ts', 1]], null]);
    // Only the next full evaluation clears them.
    const full = read(observed('4', 6, []));
    expect([state(full), changes(full)]).toEqual([['complete', at(2), 'pass'], [['resolved', 'src/core/a.ts', 1]]]);
    // A gap after that brings back no violation, and does not pass either.
    expect(state(read({ kind: 'gap', reason: 'archctx_refused', code: 'AC_CODE_FACTS_UNAVAILABLE', reasonCode: null }))).toEqual(['unavailable', at(2), 'unmeasured']);
    // Violations of other constraints have no file here, so the section only counts them. The count follows the same rule.
    const others = (section: ArchitectureWorktreeConstraintsV1) => [...state(section), section.other_violations];
    expect(others(read(observed('5', 7, [], { status: 'violated', otherViolations: 2 })))).toEqual(['complete', at(2), 'violated', 2]);
    expect(others(read({ kind: 'gap', reason: 'timeout' }))).toEqual(['unavailable', at(2), 'violated', 2]);
    expect(others(read(observed('6', 8, [], { ...partial, status: 'violated', otherViolations: 1 })))).toEqual(['incomplete', at(2), 'violated', 2]);
    expect(others(read(observed('6', 8, [], { ...partial, status: 'violated', otherViolations: 3 })))).toEqual(['incomplete', at(2), 'violated', 3]);
    expect(others(read(observed('7', 9, [])))).toEqual(['complete', at(2), 'pass', 0]);
  });

  test('evidence never crosses a change of commit, checkout, rules or provider', () => {
    const other = 'd'.repeat(40);
    const start = () => { const read = checkout(); read(observed('0', 1, [A])); read(observed('1', 2, [A, B])); return read; };
    const { snapshot } = observed('1', 3, []);
    const nothing = [['unavailable', null, 'unmeasured'], []];
    // The map moved to another commit, and the read gave no evaluation of it, or one of the older commit.
    for (const read of [{ kind: 'gap', reason: 'timeout' }, observed('1', 3, [A, B])] as const) {
      const section = start()(read, other);
      expect([state(section), changes(section)]).toEqual(nothing);
    }
    const committed = start()(observed('0', 3, [A, B], { snapshot: { ...snapshot, headSha: other, worktreeDigest: digest('0') } }), other);
    expect([state(committed), changes(committed).map(([change]) => change)]).toEqual([['complete', at(3), 'violated'], ['existing', 'existing']]);
    for (const change of [{ snapshot: { ...snapshot, workspaceId: 'workspace.ffffffffffffffff' } }, { rulesDigest: digest('b') }, { providerVersion: '9.9.9' }]) {
      const section = start()(observed('1', 3, [B], change), COMMIT, change.providerVersion);
      expect([state(section), changes(section)]).toEqual([['complete', null, 'violated'], [['unmeasured', 'src/core/b.ts', 1]]]);
    }
  });

  test('the section leaves the retained commit counts as they were, and a broken section is its own gap', () => {
    const clean = mapOf(COMMIT, { state: 'ok', imports: 40, edges: [] });
    const { section } = advanceConstraints(null, observed('1', 2, [B]), clean);
    const map = retainSameCommitCleanMeasurements(clean, withWorktreeConstraints(mapOf(COMMIT), section));
    expect(map.layers.violations).toEqual({ ...mapOf(COMMIT).layers.violations, layer_direction: { state: 'ok', imports: 40, edges: [] } });
    expect(map.layers.worktree_constraints).toEqual(section);
    const [finding] = section.findings as [ArchitectureWorktreeConstraintsV1['findings'][number]];
    const evidence = { workspace: 'workspace.0123456789abcdef', worktree_digest: digest('0'), rules_digest: digest('a'), measured_at: at(1) };
    for (const change of [
      { findings: [{ ...finding, change: 'introduced' }] }, { findings: [{ ...finding, change: 'stale' }] }, { findings: [finding, finding] },
      { baseline: evidence }, { baseline: { ...evidence, workspace: 'workspace.ffffffffffffffff' }, findings: [] }, { baseline: { ...evidence, rules_digest: digest('b') }, findings: [] },
      { findings: [{ ...finding, from_path: '/Users/someone/a.ts' }] }, { findings: [{ ...finding, source: 'component.gone' }] },
      { findings: [{ ...finding, source_layer: 'effects' }] }, { findings: [{ ...finding, count: 0 }] }, { verdict: 'pass' },
    ]) {
      const broken = { ...section, ...change } as ArchitectureWorktreeConstraintsV1;
      expect(() => decodeArchitectureMap({ ...map, layers: { ...map.layers, worktree_constraints: broken } })).toThrow('architecture_map_invalid');
      const served = withWorktreeConstraints(map, broken);
      expect(served.layers).toEqual({ ...map.layers, worktree_constraints: { measurement: { state: 'unavailable', reason: 'contract_invalid' }, baseline: null, findings: [], other_violations: 0 } });
    }
  });

  test('the worker refreshes stale code facts once, reuses an evaluation of the same inputs, and only names the command when it may not refresh', () => {
    const root = realpathSync(moduleRepository());
    const scratch = mkdtempSync(join(tmpdir(), 'repo-harness-constraints-'));
    try {
      fixtureWrite(root, '.archcontext/manifest.yaml', fixtureYaml({ schemaVersion: 'archcontext.manifest/v1',
        model: { layout: 'split', root: '.archcontext/model', layers: ['effects', 'core'] }, runtime: { contextBudgetBytes: 12288 } }));
      fixtureWrite(root, `.archcontext/model/constraints/${RULE}.yaml`, fixtureYaml({ schemaVersion: 'archcontext.constraint/v1', id: RULE,
        name: 'Layer direction', severity: 'warning', scope: {}, rule: { type: 'layer-direction' }, rationale: 'Core cannot import effects.' }));
      for (const [id, layer] of [[CORE, 'core'], [EFFECTS, 'effects']] as const) {
        fixtureWrite(root, `.archcontext/model/nodes/${id}.yaml`, fixtureYaml({ schemaVersion: 'archcontext.node/v2', kind: 'component', id, name: id,
          parent: MODULE_ID, status: 'active', summary: id, layer, source: { include: [`src/${layer}/**`] } }));
      }
      fixtureWrite(root, 'src/effects/worker.ts', 'export {};\n');
      fixtureWrite(root, 'src/core/b.ts', 'export {};\n');
      const commit = fixtureCommit(root);
      const policy = { provider: 'archctx', applyMode: 'manual', requiredVersion: ARCHCTX_REQUIRED_VERSION, timeoutMs: 60_000 } as const;
      const env = { ...process.env, ARCHCONTEXT_STATE_DIR: join(scratch, 'state') };
      const map = { commit, archctx_version: ARCHCTX_REQUIRED_VERSION };
      let history: ConstraintHistory | null = null;
      const cycle = (options: Parameters<typeof observeWorktreeConstraints>[2]) => {
        const next = advanceConstraints(history, observeWorktreeConstraints(root, history?.latest ?? null, options), map);
        history = next.history;
        return next.section;
      };
      const refused = cycle({ env, policy: { ...policy, provider: 'disabled', applyMode: 'disabled' } });
      expect([refused.measurement, refused.baseline]).toMatchObject([{ state: 'incomplete', reason_codes: ['code-facts-unavailable'] }, null]);
      expect(constraintRecovery(refused)).toBe('rh arch index seed --json');
      const clean = cycle({ env, policy });
      expect([state(clean)[0], constraintVerdict(clean), clean.findings]).toEqual(['complete', 'pass', []]);
      const cleanAt = clean.baseline!.measured_at;
      const edit = (text: string) => { fixtureWrite(root, 'src/core/b.ts', text); return cycle({ env, policy }); };
      const introduced = edit("import '../effects/worker';\n");
      expect([state(introduced), changes(introduced)]).toEqual([['complete', cleanAt, 'violated'], [['introduced', 'src/core/b.ts', 1]]]);
      expect(cycle({ env, policy })).toEqual(introduced);
      expect(changes(edit("// Again.\nimport '../effects/worker';\n"))).toEqual(changes(introduced));
      expect([state(edit('export {};\n')), fixtureGit(root, ['status', '--porcelain'])]).toEqual([['complete', cleanAt, 'pass'], '']);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('operator architecture refactor decisions', () => {
  const makeDecision = (hex: string, status: RefactorDecisionV1['status'], reason = 'Decided for module boundary', extra: Partial<RefactorDecisionV1> = {}): RefactorDecisionV1 => ({
    schemaVersion: REFACTOR_DECISION_SCHEMA_VERSION,
    namespace: 'product.repo-harness',
    recommendationId: `recommendation.${hex.padStart(16, '0')}`,
    fingerprint: `sha256:${hex.padStart(64, 'a')}`,
    fingerprintSchemaVersion: REFACTOR_RECOMMENDATION_FINGERPRINT_SCHEMA_VERSION,
    category: 'structural_observation',
    kind: 'cycle',
    subject: { selectorKind: 'node', stableKey: `node:${MODULE_ID}`, subjectSelectorId: `subject.node.${hex.padStart(16, 'b')}` },
    affectedNodeIds: [MODULE_ID],
    affectedNodeCount: 1,
    regressesFrom: null,
    status,
    observationMetrics: { cycleCount: 2, instability: null },
    reason,
    actor: { kind: 'cli', id: 'gatekeeper' },
    decidedAt: '2026-11-21T08:00:00.000Z',
    provenance: { headSha: '1'.repeat(40), assessmentDigest: `sha256:${'2'.repeat(64)}`, baselineSnapshotDigest: `sha256:${'3'.repeat(64)}` },
    ...extra,
  });

  test('reads unadopted, empty, sorted active-first decisions, skips transient ChangeSet files, redacts secrets, and serves GET /architecture/refactor', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'operator-refactor-')));
    try {
      const repo = join(base, 'repo'), home = join(base, 'home');
      mkdirSync(repo, { recursive: true }); mkdirSync(home, { recursive: true });
      expect(readRefactorDecisions(repo)).toEqual({
        schema_version: 'repo-harness.architecture-refactor.v1',
        adopted: false,
        counts: { accepted: 0, acknowledged: 0, deferred: 0, resolved: 0, rejected: 0, waived: 0 },
        decisions: [],
      });
      mkdirSync(join(repo, '.archcontext'), { recursive: true });
      writeFileSync(join(repo, '.archcontext/manifest.yaml'), 'schemaVersion: archcontext.manifest/v1\n');
      expect(readRefactorDecisions(repo).adopted).toBe(true);
      expect(readRefactorDecisions(repo).decisions).toEqual([]);

      const dir = join(repo, REFACTOR_DECISION_DIRECTORY);
      mkdirSync(dir, { recursive: true });
      const resolved = makeDecision('1', 'resolved');
      const deferred = makeDecision('3', 'deferred', 'Defer component cycle split', { kind: 'component-cycle' });
      const acceptedB = makeDecision('4', 'accepted', `Fix ${repo}/src/secret.ts and /Users/alice/key`);
      const acceptedA = makeDecision('2', 'accepted', 'Split cycle', { category: 'refactor_proposal', kind: null, observationMetrics: null });
      for (const item of [resolved, deferred, acceptedB, acceptedA]) {
        writeFileSync(join(dir, `${item.recommendationId}.json`), serializeRefactorDecision(item));
      }
      // Transient ChangeSet and atomic-decide temp files are skipped cleanly.
      writeFileSync(join(dir, `${resolved.recommendationId}.json.archctx-backup`), 'transient');
      writeFileSync(join(dir, `${resolved.recommendationId}.json.archctx-tmp-123-1`), 'transient');
      writeFileSync(join(dir, `${resolved.recommendationId}.json.tmp-4242-1732300000000`), 'transient');

      const snapshot = readRefactorDecisions(repo);
      expect(snapshot.counts).toEqual({ accepted: 2, acknowledged: 0, deferred: 1, resolved: 1, rejected: 0, waived: 0 });
      expect(snapshot.decisions.map(item => [item.recommendation_id, item.status, item.kind, item.cli_verify_command])).toEqual([
        [acceptedA.recommendationId, 'accepted', null, architectureRefactorVerifyCommand(acceptedA.recommendationId)],
        [acceptedB.recommendationId, 'accepted', 'cycle', architectureRefactorVerifyCommand(acceptedB.recommendationId)],
        [deferred.recommendationId, 'deferred', 'component-cycle', architectureRefactorVerifyCommand(deferred.recommendationId)],
        [resolved.recommendationId, 'resolved', 'cycle', architectureRefactorVerifyCommand(resolved.recommendationId)],
      ]);
      for (const kind of ALL_REFACTOR_DECISION_KINDS) {
        expect(decodeArchitectureRefactorDecisions({
          ...snapshot,
          decisions: snapshot.decisions.map(item => (item.recommendation_id === deferred.recommendationId ? { ...item, kind } : item)),
        }).decisions.find(item => item.recommendation_id === deferred.recommendationId)?.kind).toBe(kind);
      }
      expect(snapshot.decisions[1]!.reason).toBe('Fix [redacted]/src/secret.ts and [redacted]');
      expect(JSON.stringify(snapshot)).not.toContain(repo);
      expect(() => decodeArchitectureRefactorDecisions({ ...snapshot, counts: { ...snapshot.counts, accepted: 0 } })).toThrow('architecture_refactor_decisions_invalid');
      expect(() => decodeArchitectureRefactorDecisions({ ...snapshot, decisions: [...snapshot.decisions].reverse() })).toThrow('architecture_refactor_decisions_invalid');

      const repoId = repoHarnessRepoIdFor(repo), at = '2026-11-21T08:00:00.000Z';
      writeFileSync(join(home, 'registered-repos.json'), JSON.stringify({
        version: 1, authorizationRevision: 1,
        repos: [{ id: repoId, path: repo, accessMode: 'read_only', source: 'adopt', registeredAt: at, lastSeenAt: at }],
      }));
      const server = await startOperatorServer({ port: 0, env: { REPO_HARNESS_HOME: home } });
      try {
        const res = await fetch(`${server.url}/api/v1/repositories/${repoId}/architecture/refactor`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(snapshot);
        const cached = await fetch(`${server.url}/api/v1/repositories/${repoId}/architecture/refactor`, { headers: { 'If-None-Match': res.headers.get('ETag')! } });
        expect(cached.status).toBe(304);

        // Malformed decision file and non-matching temp suffix both fail closed with 422 model_invalid.
        for (const badName of ['recommendation.ffffffffffffffff.json', `${resolved.recommendationId}.json.tmp-bad`]) {
          writeFileSync(join(dir, badName), '{"broken":true}\n');
          const bad = await fetch(`${server.url}/api/v1/repositories/${repoId}/architecture/refactor`);
          expect([bad.status, await bad.json()]).toEqual([422, { code: 'model_invalid' }]);
          rmSync(join(dir, badName));
        }

        // Symlinked decision file fails closed with 422 path_escape.
        const outside = join(base, 'outside.json');
        writeFileSync(outside, serializeRefactorDecision(makeDecision('9', 'waived')));
        symlinkSync(outside, join(dir, 'recommendation.0000000000000009.json'));
        const escaped = await fetch(`${server.url}/api/v1/repositories/${repoId}/architecture/refactor`);
        expect([escaped.status, await escaped.json()]).toEqual([422, { code: 'path_escape' }]);
      } finally { await server.close(); }
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test('retainSameCommitCleanMeasurements preserves ok sections on dirty worktree at same commit and drops them on commit move', () => {
    const clean = projectArchitectureMap({
      repository_id: 'repo.0123456789abcdef',
      commit: 'a'.repeat(40),
      head_ref: 'main',
      archctx_version: ARCHCTX_REQUIRED_VERSION,
      collected_at: '2026-12-27T00:00:00.000Z',
      nodes: [{ id: 'capability.core.alpha', kind: 'capability', name: 'Alpha', status: 'active', layer: 'core', parent: null, summary: 'Alpha', domain: 'core', namespace: null, mount: null }],
      relations: [],
      flows: [],
      flow_evidence: [],
      sizes: { state: 'ok', lines: new Map([['src/a.ts', 12]]), owners: new Map([['src/a.ts', 'capability.core.alpha']]) },
      dependencies: { state: 'ok', matrix: [] },
      layer_order: { state: 'ok', layers: ['core'] },
      layers: {
        changes: { state: 'unavailable', reason: 'history_starts_today' },
        violations: {
          debt: { state: 'ok', items: [] },
          flows: { state: 'ok', proven: 0, selectors: 0, unproven: 0, used_unproven: 0, unprovable: [], evidence: [] },
          anchors: { state: 'ok', citations: 0, nodes: [] },
          dependencies: { state: 'ok', edges: [] },
          layer_direction: { state: 'ok', imports: 0, edges: [] },
        },
        pull_requests: { state: 'ok', observed_at: '2026-12-27T00:00:00.000Z', pull_requests: [] },
        tests: { state: 'unavailable', reason: 'tests_pending' },
        decisions: { state: 'ok', items: [] },
      },
    });
    const dirtySameCommit = projectArchitectureMap({
      repository_id: clean.repository_id,
      commit: clean.commit,
      head_ref: 'main',
      archctx_version: ARCHCTX_REQUIRED_VERSION,
      collected_at: '2026-12-27T00:05:00.000Z',
      nodes: clean.nodes,
      relations: [],
      flows: [],
      flow_evidence: [],
      sizes: { state: 'unavailable', reason: 'model_worktree_dirty' },
      dependencies: { state: 'unavailable', reason: 'code_facts_worktree_dirty' },
      layer_order: clean.layer_order,
      layers: {
        changes: clean.layers.changes,
        violations: {
          debt: { state: 'unavailable', reason: 'code_facts_worktree_dirty' },
          flows: { state: 'unavailable', reason: 'code_facts_worktree_dirty' },
          anchors: { state: 'unavailable', reason: 'code_facts_worktree_dirty' },
          dependencies: { state: 'unavailable', reason: 'code_facts_worktree_dirty' },
          layer_direction: { state: 'unavailable', reason: 'code_facts_worktree_dirty' },
        },
        pull_requests: { state: 'unavailable', reason: 'model_worktree_dirty' },
        tests: clean.layers.tests,
        decisions: clean.layers.decisions,
      },
    });
    const retained = retainSameCommitCleanMeasurements(clean, dirtySameCommit);
    expect(retained.sizes).toEqual(clean.sizes);
    expect(retained.dependencies).toEqual(clean.dependencies);
    expect(retained.layers.pull_requests).toEqual(clean.layers.pull_requests);
    expect(retained.layers.violations).toEqual(clean.layers.violations);
    const movedCommit = retainSameCommitCleanMeasurements(clean, { ...dirtySameCommit, commit: 'b'.repeat(40) });
    expect(movedCommit.sizes).toEqual(dirtySameCommit.sizes);
    expect(movedCommit.dependencies).toEqual(dirtySameCommit.dependencies);
  });

  test('ArchitectureModelReader links subtree-matching ADRs as kind adr in ModuleDetailV1', () => {
    const root = moduleRepository();
    try {
      const adrPath = 'docs/adr/ADR-0001-module-boundary.md';
      fixtureWrite(root, adrPath, [
        '---',
        'schemaVersion: archcontext.adr/v1',
        'id: adr.0001.module-boundary',
        'title: Keep module boundary local',
        'status: accepted',
        'decidedAt: 2026-12-27',
        `appliesTo: [${MODULE_ID}]`,
        'supersedes: []',
        '---',
        '',
        '# Keep module boundary local',
        '',
      ].join('\n'));
      fixtureCommit(root);
      const detail = decodeArchitectureModuleDetail(new ArchitectureModelReader(root).detail(MODULE_ID));
      expect(detail.linked_docs).toContainEqual({ path: adrPath, kind: 'adr', status: 'accepted' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
