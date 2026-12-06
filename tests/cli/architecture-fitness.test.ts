import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NativeContextExportV1, NativeModelRecord } from 'archctx-contracts';
import {
  ARCH_FITNESS_POLICY_SCHEMA,
  ARCH_FITNESS_REPORT_SCHEMA,
  ARCH_SNAPSHOT_DIFF_SCHEMA,
  archVerifyExitCode,
  diffArchitectureSnapshots,
  evaluateArchitectureFitness,
  FitnessError,
  formatArchitectureFitnessText,
  formatArchitectureSnapshotDiffText,
  parseArchimapMeasureReport,
  parseFitnessPolicy,
  SNAPSHOT_IMPACT_KINDS,
  STANDARD_FITNESS_POLICY,
  type ArchimapMeasureFactsV1,
  type FitnessPolicyV1,
} from '../../src/core/architecture/arch-verify';
import {
  DEFAULT_FITNESS_POLICY_PATH,
  runFitnessCheckEffect,
  runSnapshotDiffEffect,
} from '../../src/effects/architecture/fitness-diff';
import {
  buildArchitectureFitnessCommand,
  buildArchitectureSnapshotDiffCommand,
} from '../../src/cli/commands/architecture-fitness';
import { commandEnvironment } from '../../src/cli/installer/command-environment';
import {
  fixtureCommit,
  fixtureWrite,
  fixtureYaml,
  MODULE_ID,
  MODULE_NODE,
  moduleRepository,
} from '../helpers/module-repository';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MEASURE_SCRIPT = resolve(import.meta.dir, '../../assets/skills/repo-harness-archimap/scripts/measure.ts');

function makeContext(overrides: Partial<{
  commit: string;
  source: 'ref' | 'worktree';
  layers: string[];
  nodes: NativeModelRecord[];
  relations: NativeModelRecord[];
  flows: NativeModelRecord[];
  decisions: NativeContextExportV1['decisions'];
  capabilityProfiles: NativeContextExportV1['capabilityProfiles'];
  documents: NativeContextExportV1['documents'];
}> = {}): NativeContextExportV1 {
  const commit = overrides.commit ?? 'a'.repeat(40);
  const source = overrides.source ?? 'ref';
  const nodes: NativeModelRecord[] = overrides.nodes ?? [
    {
      schemaVersion: 'archcontext.node/v2',
      id: 'capability.alpha.orders',
      kind: 'capability',
      name: 'Orders',
      status: 'active',
      layer: 'effects',
      summary: 'Manage orders.',
      responsibilities: ['Create and read orders.'],
      source: {
        include: ['src/orders/**'],
        exclude: ['src/orders/legacy/**'],
        entrypoints: [
          {
            id: 'entrypoint.orders.create',
            path: 'src/orders/create.ts',
            symbols: [
              { name: 'createOrder', sinks: [{ id: 'sink.orders.store', path: 'src/orders/store.ts', symbol: 'save' }] },
              { name: 'validateOrder', sinks: [{ id: 'sink.orders.store', path: 'src/orders/store.ts', symbol: 'save' }] },
            ],
          },
        ],
      },
      extensions: {
        harnessTier: 'plugin',
        harnessContract: 'Surface',
        verification: ['bun run check:type'],
        behaviorSpecs: [{ id: 'order-create', path: 'specs/order-create.md' }],
      },
    },
    {
      schemaVersion: 'archcontext.node/v2',
      id: 'component.orders.store',
      kind: 'component',
      name: 'Order Store',
      status: 'active',
      parent: 'capability.alpha.orders',
      layer: 'core',
      summary: 'Persist orders.',
    },
    {
      schemaVersion: 'archcontext.node/v2',
      id: 'capability.beta.billing',
      kind: 'capability',
      name: 'Billing',
      status: 'active',
      layer: 'effects',
      summary: 'Bill customers.',
      responsibilities: ['Charge orders.'],
      extensions: {
        harnessTier: 'core',
        harnessContract: 'Check',
      },
    },
  ];

  const relations: NativeModelRecord[] = overrides.relations ?? [
    {
      schemaVersion: 'archcontext.relation/v1',
      id: 'relation.billing.orders',
      kind: 'calls',
      source: 'capability.beta.billing',
      target: 'capability.alpha.orders',
      intent: 'Read order totals.',
    },
    {
      schemaVersion: 'archcontext.relation/v1',
      id: 'relation.orders.store',
      kind: 'calls',
      source: 'capability.alpha.orders',
      target: 'component.orders.store',
      intent: 'Store orders.',
    },
  ];

  const flows: NativeModelRecord[] = overrides.flows ?? [
    {
      schemaVersion: 'archcontext.flow/v1',
      id: 'flow.orders.create',
      capabilityId: 'capability.alpha.orders',
      name: 'Create Order',
      applicability: 'required',
      participants: [
        { id: 'orders', nodeId: 'capability.alpha.orders' },
        { id: 'store', nodeId: 'component.orders.store' },
      ],
      steps: [{ id: 'save', from: 'orders', to: 'store', label: 'Save', evidence: { entrypointId: 'entrypoint.orders.create', sourceSymbol: 'createOrder', sinkId: 'sink.orders.store' } }],
      outcomes: [],
    },
    {
      schemaVersion: 'archcontext.flow/v1',
      id: 'flow.billing.na',
      capabilityId: 'capability.beta.billing',
      name: 'Billing Flow',
      applicability: 'not-applicable',
      rationale: 'Handled via batch ledger.',
    },
  ];

  const decisions = overrides.decisions ?? [
    {
      id: 'adr.orders.store',
      title: 'Use dedicated store',
      status: 'accepted',
      decidedAt: '2026-01-01',
      appliesTo: ['capability.alpha.orders'],
      supersedes: [],
      path: '.archcontext/decisions/adr.orders.store.md',
    },
  ];

  const capabilityProfiles = overrides.capabilityProfiles ?? [
    {
      nodeId: 'capability.alpha.orders',
      status: 'active',
      domain: 'alpha',
      name: 'Orders',
      modulePath: 'docs/architecture/modules/alpha/orders.md',
      contractFiles: { agents: 'AGENTS.md', claude: 'CLAUDE.md' },
      includeAnchors: ['src/orders'],
      lspProfile: 'typescript-lsp',
      verification: ['bun run check:type'],
      directChildNodeIds: ['component.orders.store'],
      componentNodeIds: ['component.orders.store'],
    },
    {
      nodeId: 'capability.beta.billing',
      status: 'active',
      domain: 'beta',
      name: 'Billing',
      modulePath: 'docs/architecture/modules/beta/billing.md',
      contractFiles: { agents: 'AGENTS.md', claude: 'CLAUDE.md' },
      includeAnchors: ['src/billing'],
      lspProfile: 'typescript-lsp',
      verification: null,
      directChildNodeIds: [],
      componentNodeIds: [],
    },
  ];

  const documents = overrides.documents ?? [
    {
      path: 'docs/architecture/modules/alpha/orders.md',
      targetId: 'target.orders',
      capabilityNodeIds: ['capability.alpha.orders'],
      presence: 'present',
      markerState: 'present',
      humanRegions: [],
      section3: { state: 'present', heading: null, bodyRanges: [], body: 'Keep orders immutable.' },
      backlog: { state: 'absent', heading: null, bodyRanges: [], body: null },
    },
    {
      path: 'docs/architecture/modules/beta/billing.md',
      targetId: 'target.billing',
      capabilityNodeIds: ['capability.beta.billing'],
      presence: 'present',
      markerState: 'present',
      humanRegions: [],
      section3: { state: 'empty', heading: null, bodyRanges: [], body: '' },
      backlog: { state: 'absent', heading: null, bodyRanges: [], body: null },
    },
  ];

  return {
    schemaVersion: 'archcontext.native-context-export/v1',
    profile: 'repo-harness/v1',
    snapshot: source === 'ref'
      ? { source: 'ref', commitSha: commit, treeOid: 'b'.repeat(40), validation: 'immutable-tree' }
      : { source: 'worktree', headSha: commit, headTreeOid: 'b'.repeat(40), validation: 'stable-read' },
    inputDigest: `sha256:${'c'.repeat(64)}`,
    inputs: [],
    allowedNodeKinds: ['capability', 'component'],
    contextBudgetBytes: 12288,
    model: {
      layers: overrides.layers ?? ['core', 'effects'],
      nodes,
      relations,
      flows,
      sourcePaths: {
        nodes: Object.fromEntries(nodes.map((n) => [String(n.id), `.archcontext/model/nodes/${String(n.id)}.yaml`])),
        relations: Object.fromEntries(relations.map((r) => [String(r.id), `.archcontext/model/relations/${String(r.id)}.yaml`])),
        flows: Object.fromEntries(flows.map((f) => [String(f.id), `.archcontext/model/flows/${String(f.id)}.yaml`])),
      },
    },
    capabilityProfiles,
    contracts: [],
    documents,
    decisions,
  };
}

describe('diffArchitectureSnapshots: semantic deltas, baseline impacts, and archimap refresh', () => {
  test('identical snapshots report zero changes, zero impacts, and no archimap refresh', () => {
    const base = makeContext({ commit: '1'.repeat(40) });
    const target = makeContext({ commit: '2'.repeat(40) });
    const diff = diffArchitectureSnapshots(base, target);

    expect(diff.schema_version).toBe(ARCH_SNAPSHOT_DIFF_SCHEMA);
    expect(diff.summary.has_changes).toBe(false);
    expect(diff.impacts).toEqual([]);
    expect(diff.archimap_refresh).toEqual({ required: false, affected_boards: [], reasons: [] });
    expect(formatArchitectureSnapshotDiffText(diff)).toContain('archimap refresh: not required');
  });

  test('detects node/relation/flow/decision deltas, baseline consumer impacts, and skips orphan node removal', () => {
    const orphanNode: NativeModelRecord = {
      schemaVersion: 'archcontext.node/v2',
      id: 'component.alpha.orphan',
      kind: 'component',
      name: 'Orphan Helper',
      status: 'deprecated',
      summary: 'Unused.',
    };
    const base = makeContext({
      commit: '1'.repeat(40),
      nodes: [...makeContext().model.nodes, orphanNode],
    });

    // Target:
    // - removes component.alpha.orphan (orphan -> no node_removed impact)
    // - removes component.orders.store (referenced by relation.orders.store & flow.orders.create -> node_removed impact)
    // - removes symbol `validateOrder` from capability.alpha.orders entrypoint -> entrypoint_removed impact
    // - changes layer + harnessTier on capability.alpha.orders -> tier_or_layer_changed impact
    // - removes relation.billing.orders between surviving nodes -> relation_removed impact
    // - removes relation.orders.store (endpoint removed -> NOT relation_removed impact)
    // - adds node component.beta.ledger
    // - modifies flow.orders.create name and decision adr.orders.store status
    // - changes extensions.behaviorSpecs on capability.alpha.orders
    const targetNodes: NativeModelRecord[] = [
      {
        schemaVersion: 'archcontext.node/v2',
        id: 'capability.alpha.orders',
        kind: 'capability',
        name: 'Orders V2',
        status: 'active',
        layer: 'cli',
        summary: 'Manage orders v2.',
        responsibilities: ['Create and read orders.'],
        source: {
          include: ['src/orders/**'],
          exclude: [],
          entrypoints: [
            {
              id: 'entrypoint.orders.create',
              path: 'src/orders/create.ts',
              symbols: [
                { name: 'createOrder', sinks: [{ id: 'sink.orders.store', path: 'src/orders/store.ts', symbol: 'save' }] },
              ],
            },
          ],
        },
        extensions: {
          harnessTier: 'core',
          harnessContract: 'Surface',
          behaviorSpecs: [{ id: 'order-create-v2', path: 'specs/order-create-v2.md' }],
        },
      },
      {
        schemaVersion: 'archcontext.node/v2',
        id: 'capability.beta.billing',
        kind: 'capability',
        name: 'Billing',
        status: 'active',
        layer: 'effects',
        summary: 'Bill customers.',
        responsibilities: ['Charge orders.'],
        extensions: { harnessTier: 'core', harnessContract: 'Check' },
      },
      {
        schemaVersion: 'archcontext.node/v2',
        id: 'component.beta.ledger',
        kind: 'component',
        name: 'Ledger',
        status: 'active',
        parent: 'capability.beta.billing',
        layer: 'core',
        summary: 'Ledger entries.',
      },
    ];

    const target = makeContext({
      commit: '2'.repeat(40),
      layers: ['core', 'effects', 'cli'],
      nodes: targetNodes,
      relations: [
        {
          schemaVersion: 'archcontext.relation/v1',
          id: 'relation.billing.ledger',
          kind: 'calls',
          source: 'capability.beta.billing',
          target: 'component.beta.ledger',
          intent: 'Record billing.',
        },
      ],
      flows: [
        {
          ...base.model.flows[0],
          name: 'Create Order V2',
        },
      ],
      decisions: [
        {
          ...base.decisions[0],
          status: 'superseded',
          supersedes: ['adr.orders.old'],
        },
      ],
    });

    const diff = diffArchitectureSnapshots(base, target);
    expect(diff.layers.changed).toBe(true);
    expect(diff.nodes.added.map((n) => n.id)).toEqual(['component.beta.ledger']);
    expect(diff.nodes.removed.map((n) => n.id)).toEqual(['component.alpha.orphan', 'component.orders.store']);
    expect(diff.nodes.changed.map((n) => n.id)).toEqual(['capability.alpha.orders']);
    expect(diff.relations.added).toEqual(['relation.billing.ledger']);
    expect(diff.relations.removed).toEqual(['relation.billing.orders', 'relation.orders.store']);
    expect(diff.flows.removed).toEqual(['flow.billing.na']);
    expect(diff.flows.changed.map((f) => f.id)).toEqual(['flow.orders.create']);
    expect(diff.decisions.changed.map((d) => d.id)).toEqual(['adr.orders.store']);

    // Check impacts strictly against baseline graph
    const byKind = new Map(diff.impacts.map((imp) => [`${imp.kind}:${imp.subject_id}`, imp]));
    expect(diff.impacts.map((i) => i.kind)).toEqual([...SNAPSHOT_IMPACT_KINDS]);

    // Orphan node removal was skipped; referenced component.orders.store emitted
    expect(byKind.has('node_removed:component.alpha.orphan')).toBe(false);
    const nodeRemoved = byKind.get('node_removed:component.orders.store')!;
    expect(nodeRemoved.callers.map((c) => c.id)).toEqual(['capability.alpha.orders']);
    expect(nodeRemoved.callees).toEqual([]);
    expect(nodeRemoved.flows).toEqual(['flow.orders.create']);

    // Entrypoint symbol removal lists baseline callers & flows
    const epRemoved = byKind.get('entrypoint_removed:capability.alpha.orders')!;
    expect(epRemoved.detail).toContain('entrypoint.orders.create#validateOrder');
    expect(epRemoved.callers.map((c) => c.id)).toEqual(['capability.beta.billing']);
    expect(epRemoved.flows).toEqual(['flow.orders.create']);

    // Relation removed between surviving nodes only (NOT relation.orders.store whose target was removed)
    expect(byKind.has('relation_removed:relation.orders.store')).toBe(false);
    const relRemoved = byKind.get('relation_removed:relation.billing.orders')!;
    expect(relRemoved.callers.map((c) => c.id)).toEqual(['capability.beta.billing']);
    expect(relRemoved.callees.map((c) => c.id)).toEqual(['capability.alpha.orders']);

    // Tier or layer changed on capability.alpha.orders lists baseline callers and callees
    const tierChanged = byKind.get('tier_or_layer_changed:capability.alpha.orders')!;
    expect(tierChanged.detail).toContain('layer effects -> cli');
    expect(tierChanged.detail).toContain('harnessTier plugin -> core');
    expect(tierChanged.callers.map((c) => c.id)).toEqual(['capability.beta.billing']);
    expect(tierChanged.callees.map((c) => c.id)).toEqual(['component.orders.store']);

    // All 4 archimap boards affected
    expect(diff.archimap_refresh.required).toBe(true);
    expect(diff.archimap_refresh.affected_boards).toEqual(['overview', 'dependencies', 'sequences', 'behavior']);

    const text = formatArchitectureSnapshotDiffText(diff);
    expect(text).toContain('baseline consumer impacts (4):');
    expect(text).toContain('archimap refresh: required (overview, dependencies, sequences, behavior)');
  });

  test('non-visual summary/decision-only change does not require archimap refresh', () => {
    const base = makeContext();
    const target = makeContext({
      nodes: base.model.nodes.map((node) =>
        node.id === 'capability.alpha.orders' ? { ...node, summary: 'Updated prose only.' } : node,
      ),
      decisions: [...base.decisions, { id: 'adr.new', title: 'New ADR', status: 'proposed', decidedAt: null, appliesTo: ['capability.alpha.orders'], supersedes: [], path: '.archcontext/decisions/adr.new.md' }],
    });
    const diff = diffArchitectureSnapshots(base, target);
    expect(diff.summary.has_changes).toBe(true);
    expect(diff.archimap_refresh.required).toBe(false);
    expect(diff.archimap_refresh.affected_boards).toEqual([]);
  });
});

describe('parseFitnessPolicy and parseArchimapMeasureReport: fail-closed validation', () => {
  test('rejects invalid schemaVersion, empty rules, duplicate IDs, unknown kind, unknown keys, and negative limits', () => {
    expect(() => parseFitnessPolicy(null)).toThrow(FitnessError);
    expect(() => parseFitnessPolicy({ schemaVersion: 'wrong/v1', rules: [] })).toThrow(FitnessError);
    expect(() => parseFitnessPolicy({ schemaVersion: ARCH_FITNESS_POLICY_SCHEMA, rules: [] })).toThrow(FitnessError);
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      extraTopLevel: true,
      rules: STANDARD_FITNESS_POLICY.rules,
    })).toThrow(/unknown key/);

    // Duplicate rule ID
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [
        { id: 'dup', name: 'Rule 1', kind: 'capability-has-flow', severity: 'error' },
        { id: 'dup', name: 'Rule 2', kind: 'capability-has-flow', severity: 'warning' },
      ],
    })).toThrow(/duplicate rule id/);

    // Unknown kind
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [{ id: 'r1', name: 'Bad', kind: 'magic-check', severity: 'error' }],
    })).toThrow(/unsupported/);

    // Unknown key on rule object
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [{ id: 'r1', name: 'Bad', kind: 'capability-has-flow', severity: 'error', bogusField: 123 }],
    })).toThrow(/unknown key/);

    // Invalid severity
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [{ id: 'r1', name: 'Bad', kind: 'capability-has-flow', severity: 'info' }],
    })).toThrow(/severity/);

    // Negative / non-integer limit and missing limit on relation-fan-limit
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [{ id: 'r1', name: 'Fan', kind: 'relation-fan-limit', severity: 'error', maxOutDegree: -1 }],
    })).toThrow(/non-negative integer/);
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [{ id: 'r1', name: 'Fan', kind: 'relation-fan-limit', severity: 'error', maxOutDegree: 1.5 }],
    })).toThrow(/non-negative integer/);
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [{ id: 'r1', name: 'Fan', kind: 'relation-fan-limit', severity: 'error' }],
    })).toThrow(/maxInDegree and\/or maxOutDegree/);

    // Empty measure-budget
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [{ id: 'r1', name: 'Budget', kind: 'measure-budget', severity: 'error' }],
    })).toThrow(/at least one measure budget/);

    // Invalid impactKind
    expect(() => parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [{ id: 'r1', name: 'Guard', kind: 'diff-impact-guard', severity: 'error', impactKinds: ['unknown_kind'] }],
    })).toThrow(/impactKinds/);
  });

  test('parseArchimapMeasureReport validates schema and rejects malformed reports', () => {
    const valid = parseArchimapMeasureReport({
      schema: 'archimap-measure/v1',
      head: 'a'.repeat(40),
      modules: [{ id: 'orders', files: 3, loc: 250, self: 1 }],
      edges: [{ from: 'billing', to: 'orders', value: 2 }],
      unresolved: { count: 0, examples: [] },
      overlaps: { total: 0, examples: [] },
      model: { uncoveredNodes: [], unknownNodes: [], duplicateNodes: [], undocumentedNodes: [] },
    });
    expect(valid.modules[0]?.loc).toBe(250);
    expect(() => parseArchimapMeasureReport({ schema: 'wrong/v1' })).toThrow(FitnessError);
    expect(() => parseArchimapMeasureReport({
      schema: 'archimap-measure/v1',
      head: 'a'.repeat(40),
      modules: [{ id: 'orders', files: -1, loc: 10, self: 0 }],
      edges: [],
      unresolved: { count: 0, examples: [] },
      overlaps: { total: 0, examples: [] },
      model: { uncoveredNodes: [], unknownNodes: [], duplicateNodes: [], undocumentedNodes: [] },
    })).toThrow(FitnessError);
  });
});

describe('evaluateArchitectureFitness: all 6 rule kinds and verdicts', () => {
  const sampleMeasure: ArchimapMeasureFactsV1 = {
    schema: 'archimap-measure/v1',
    head: '2'.repeat(40),
    modules: [
      { id: 'orders', files: 4, loc: 600, self: 1 },
      { id: 'billing', files: 2, loc: 120, self: 0 },
    ],
    edges: [{ from: 'orders', to: 'billing', value: 3 }],
    unresolved: { count: 2, examples: ['src/orders/a.ts -> ./missing'] },
    overlaps: { total: 1, examples: [{ path: 'src/shared.ts', modules: ['orders', 'billing'] }] },
    model: {
      uncoveredNodes: ['capability.gamma.orphan'],
      unknownNodes: [],
      duplicateNodes: [],
      undocumentedNodes: ['capability.beta.billing'],
    },
  };

  test('evaluates all 6 rule kinds with deterministic violation sorting and findings verdict', () => {
    const base = makeContext({ commit: '1'.repeat(40) });
    const target = makeContext({
      commit: '2'.repeat(40),
      relations: base.model.relations.filter((r) => r.id !== 'relation.billing.orders'),
      decisions: [
        { id: 'adr.empty', title: 'Empty', status: 'accepted', decidedAt: null, appliesTo: [], supersedes: [], path: '.archcontext/decisions/adr.empty.md' },
        { id: 'adr.bad', title: 'Bad', status: 'accepted', decidedAt: null, appliesTo: ['capability.unknown.x', 'global'], supersedes: [], path: '.archcontext/decisions/adr.bad.md' },
      ],
      flows: [
        base.model.flows[0],
        { schemaVersion: 'archcontext.flow/v1', id: 'flow.billing.bad', capabilityId: 'capability.beta.billing', name: 'Empty NA', applicability: 'not-applicable', rationale: '   ' },
      ],
    });
    const diff = diffArchitectureSnapshots(base, target);

    const policy: FitnessPolicyV1 = parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [
        { id: 'req-section3', name: 'Capabilities need section3', kind: 'node-field-required', severity: 'error', field: 'section3', nodeKinds: ['capability'] },
        { id: 'req-verification', name: 'Capabilities need verification', kind: 'node-field-required', severity: 'error', field: 'verification', nodeKinds: ['capability'] },
        { id: 'req-flow', name: 'Capabilities need flow', kind: 'capability-has-flow', severity: 'error' },
        { id: 'valid-decisions', name: 'Decisions valid', kind: 'decision-applies-to-valid', severity: 'error', allowedTargets: ['global'] },
        { id: 'fan-limit', name: 'Fan limit', kind: 'relation-fan-limit', severity: 'warning', maxOutDegree: 0 },
        {
          id: 'measure-limits',
          name: 'Measure budgets',
          kind: 'measure-budget',
          severity: 'error',
          maxModuleLoc: 500,
          maxUnresolvedImports: 1,
          maxOverlaps: 0,
          maxUncoveredNodes: 0,
          maxUndocumentedNodes: 0,
          forbiddenEdges: [{ from: 'orders', to: 'billing' }],
        },
        { id: 'impact-guard', name: 'No dropped relations', kind: 'diff-impact-guard', severity: 'error', impactKinds: ['relation_removed'] },
      ],
    });

    const report = evaluateArchitectureFitness({
      context: target,
      policy,
      policySource: 'test-policy.yaml',
      measure: sampleMeasure,
      diff,
    });

    expect(report.schema_version).toBe(ARCH_FITNESS_REPORT_SCHEMA);
    expect(report.verdict).toBe('findings');
    expect(archVerifyExitCode(report.verdict)).toBe(1);

    const byId = new Map(report.rules.map((r) => [r.id, r]));
    expect(byId.get('req-section3')?.violations.map((v) => v.subject_id)).toEqual(['capability.beta.billing']);
    expect(byId.get('req-verification')?.violations.map((v) => v.subject_id)).toEqual(['capability.beta.billing']);
    expect(byId.get('req-flow')?.violations.map((v) => v.subject_id)).toEqual(['capability.beta.billing']);
    // `global` is allowed, `capability.unknown.x` is flagged, and `adr.empty` is flagged
    expect(byId.get('valid-decisions')?.violations.map((v) => v.subject_id)).toEqual(['adr.bad', 'adr.empty']);
    expect(byId.get('fan-limit')?.status).toBe('findings');
    expect(byId.get('fan-limit')?.violations.map((v) => v.subject_id)).toEqual(['capability.alpha.orders']);
    // Measure budget: 1 LOC + 1 unresolved + 1 overlap + 1 uncovered + 1 undocumented + 1 forbidden edge = 6
    expect(byId.get('measure-limits')?.count).toBe(6);
    expect(byId.get('impact-guard')?.violations.map((v) => v.subject_id)).toEqual(['relation.billing.orders']);

    const text = formatArchitectureFitnessText(report);
    expect(text).toContain('verdict  findings');
    expect(text).toContain('req-section3  error  findings  1');
  });

  test('measure-budget and diff-impact-guard return unavailable when inputs omitted; all-unavailable verdict is error (exit 2)', () => {
    const context = makeContext();
    const policy = parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [
        { id: 'm1', name: 'LOC budget', kind: 'measure-budget', severity: 'error', maxModuleLoc: 100 },
        { id: 'd1', name: 'No removals', kind: 'diff-impact-guard', severity: 'error', impactKinds: ['node_removed'] },
      ],
    });

    const report = evaluateArchitectureFitness({ context, policy, policySource: 'unavailable.yaml' });
    expect(report.rules.every((r) => r.status === 'unavailable')).toBe(true);
    expect(report.verdict).toBe('error');
    expect(archVerifyExitCode(report.verdict)).toBe(2);
    expect(formatArchitectureFitnessText(report)).toContain('verdict  error');
  });

  test('warning-only findings still produce verdict pass (exit 0)', () => {
    const context = makeContext();
    const policy = parseFitnessPolicy({
      schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
      rules: [
        { id: 'fan-warn', name: 'Strict warning fan-out', kind: 'relation-fan-limit', severity: 'warning', maxOutDegree: 0 },
      ],
    });
    const report = evaluateArchitectureFitness({ context, policy, policySource: 'warn.yaml' });
    expect(report.rules[0]?.status).toBe('findings');
    expect(report.summary.warning_findings).toBe(1);
    expect(report.summary.error_findings).toBe(0);
    expect(report.verdict).toBe('pass');
    expect(archVerifyExitCode(report.verdict)).toBe(0);
  });

  test('STANDARD_FITNESS_POLICY passes clean context', () => {
    const report = evaluateArchitectureFitness({
      context: makeContext(),
      policy: STANDARD_FITNESS_POLICY,
      policySource: 'preset:standard',
    });
    expect(report.verdict).toBe('pass');
    expect(report.rules.every((r) => r.status === 'pass')).toBe(true);
  });
});

describe('CLI command environment declarations', () => {
  test('snapshot-diff and fitness commands declare environment both', () => {
    const diffCmd = buildArchitectureSnapshotDiffCommand();
    const fitnessCmd = buildArchitectureFitnessCommand();
    expect(diffCmd.name()).toBe('snapshot-diff');
    expect(fitnessCmd.name()).toBe('fitness');
    expect(commandEnvironment(diffCmd)).toBe('both');
    expect(commandEnvironment(fitnessCmd)).toBe('both');
  });
});

describe('Real multi-commit Git repository & measure.ts end-to-end integration', () => {
  function setupMultiCommitRepo(): { root: string; baseSha: string; headSha: string; measurePath: string } {
    const root = realpathSync(moduleRepository());
    roots.push(root);

    // Add product.yaml, projection manifest for measure.ts, and a second capability + relation in base commit
    fixtureWrite(root, '.archcontext/product.yaml', fixtureYaml({
      schemaVersion: 'archcontext.product/v1',
      id: 'product.test',
      name: 'test',
      purpose: 'Test snapshot-diff and fitness.',
      capabilities: ['test'],
      nonGoals: [],
      riskDomains: [],
      successCriteria: ['Fitness runs cleanly.'],
      users: [{ description: 'Developer.', id: 'developer' }],
    }));
    fixtureWrite(root, '.archcontext/model/nodes/capability.test.consumer.yaml', fixtureYaml({
      schemaVersion: 'archcontext.node/v2',
      id: 'capability.test.consumer',
      kind: 'capability',
      name: 'Consumer',
      status: 'active',
      summary: 'Consumes test module.',
      responsibilities: ['Call test module.'],
      source: { include: ['src/consumer/**'] },
      extensions: { contractFiles: { agents: 'AGENTS.md', claude: 'CLAUDE.md' }, lspProfile: 'typescript-lsp' },
    }));
    fixtureWrite(root, '.archcontext/model/flows/flow.consumer.na.yaml', fixtureYaml({
      schemaVersion: 'archcontext.flow/v1',
      id: 'flow.consumer.na',
      capabilityId: 'capability.test.consumer',
      name: 'Consumer N/A',
      applicability: 'not-applicable',
      rationale: 'Delegates directly to test module.',
    }));
    fixtureWrite(root, '.archcontext/model/relations/relation.consumer.module.yaml', fixtureYaml({
      schemaVersion: 'archcontext.relation/v1',
      id: 'relation.consumer.module',
      kind: 'calls',
      source: 'capability.test.consumer',
      target: MODULE_ID,
      intent: 'Read module data.',
    }));
    fixtureWrite(root, 'src/consumer/index.ts', "import { read } from '../module/read';\nexport const run = () => read();\n");
    fixtureWrite(root, 'docs/architecture/modules/test/consumer.md', '## 1. Generated summary\nSummary.\n\n## 3. Decisions\nDelegate cleanly.\n');
    fixtureWrite(root, 'docs/architecture/.projection-manifest.json', JSON.stringify({
      schemaVersion: 'archcontext.architecture-docs-projection-manifest/v4',
      semanticBaseline: {
        capabilities: [
          { capabilityId: MODULE_ID, memberNodeIds: ['component.module.core'] },
          { capabilityId: 'capability.test.consumer', memberNodeIds: [] },
        ],
      },
      targets: {
        'target.module': { type: 'entity-summary', scope: { kind: 'entity', entityKind: 'capability', id: MODULE_ID }, path: 'docs/architecture/modules/test/module.md' },
        'target.consumer': { type: 'entity-summary', scope: { kind: 'entity', entityKind: 'capability', id: 'capability.test.consumer' }, path: 'docs/architecture/modules/test/consumer.md' },
      },
    }, null, 2));
    fixtureWrite(root, 'archimap-modules.json', JSON.stringify({
      modules: [
        { id: 'module', include: ['src/module/**'], nodes: [MODULE_ID] },
        { id: 'consumer', include: ['src/consumer/**'], nodes: ['capability.test.consumer'] },
      ],
    }, null, 2));

    const baseSha = fixtureCommit(root);

    // Commit 2: remove relation.consumer.module between surviving nodes & add harnessTier on MODULE_ID
    rmSync(join(root, '.archcontext/model/relations/relation.consumer.module.yaml'));
    fixtureWrite(root, MODULE_NODE, fixtureYaml({
      schemaVersion: 'archcontext.node/v2',
      id: MODULE_ID,
      kind: 'capability',
      name: 'Test Module',
      status: 'active',
      summary: 'Read a committed module.',
      responsibilities: ['Keep committed content separate from worktree observations.'],
      source: {
        include: ['src/module/**'],
        entrypoints: [{ id: 'entrypoint.module.read', path: 'src/module/read.ts', symbols: [{ name: 'read', sinks: [{ id: 'sink.module.core', path: 'src/module/core.ts', symbol: 'project' }] }] }],
      },
      extensions: {
        harnessTier: 'plugin',
        contractFiles: { agents: 'AGENTS.md', claude: 'CLAUDE.md' },
        lspProfile: 'typescript-lsp',
        verification: ['bun run check:type'],
      },
    }));
    const headSha = fixtureCommit(root);

    // Run real measure.ts to produce an archimap-measure/v1 JSON artifact
    const measureRun = spawnSync('bun', [
      MEASURE_SCRIPT,
      '--modules', join(root, 'archimap-modules.json'),
      '--model', '.archcontext/model/nodes',
      '--root', root,
    ], { encoding: 'utf8' });
    if (measureRun.status !== 0) {
      throw new Error(`measure.ts failed (${measureRun.status}): ${measureRun.stderr}`);
    }
    const measurePath = join(root, 'measure-report.json');
    fixtureWrite(root, 'measure-report.json', measureRun.stdout);

    return { root, baseSha, headSha, measurePath };
  }

  test('runSnapshotDiffEffect compares real commits and rejects invalid options/refs', () => {
    const { root, baseSha, headSha } = setupMultiCommitRepo();

    expect(runSnapshotDiffEffect(root, {})).toMatchObject({ ok: false, exitCode: 2 });
    expect(runSnapshotDiffEffect(root, { base: baseSha, head: headSha, worktree: true }))
      .toMatchObject({ ok: false, exitCode: 2 });
    expect(runSnapshotDiffEffect(root, { base: 'no-such-ref' }))
      .toMatchObject({ ok: false, exitCode: 2 });

    const jsonRes = runSnapshotDiffEffect(root, { base: baseSha, head: headSha, json: true });
    if (!jsonRes.ok) throw new Error(jsonRes.error);
    expect(jsonRes.exitCode).toBe(0);
    const diff = JSON.parse(jsonRes.document);
    expect(diff.schema_version).toBe(ARCH_SNAPSHOT_DIFF_SCHEMA);
    expect(diff.relations.removed).toEqual(['relation.consumer.module']);
    expect(diff.impacts.map((i: { kind: string; subject_id: string }) => `${i.kind}:${i.subject_id}`)).toEqual([
      'relation_removed:relation.consumer.module',
      `tier_or_layer_changed:${MODULE_ID}`,
    ]);
    expect(diff.archimap_refresh.required).toBe(true);
    expect(diff.archimap_refresh.affected_boards).toEqual(['dependencies']);

    const textRes = runSnapshotDiffEffect(root, { base: baseSha, worktree: true });
    if (!textRes.ok) throw new Error(textRes.error);
    expect(textRes.document).toContain('relation_removed');
    expect(textRes.document).toContain('worktree:');
  }, 60_000);

  test('runFitnessCheckEffect resolves presets, default .ai/harness/fitness.yaml, real measure.ts report, and --base diff', () => {
    const { root, baseSha, measurePath } = setupMultiCommitRepo();

    // Missing default policy fails closed (exit 2)
    const missing = runFitnessCheckEffect(root, {});
    expect(missing.ok).toBe(false);
    expect(missing.exitCode).toBe(2);
    if (!missing.ok) expect(missing.error).toContain('fitness_policy_missing');

    // Invalid option combinations fail closed (exit 2)
    expect(runFitnessCheckEffect(root, { policy: 'a.yaml', preset: 'standard' }))
      .toMatchObject({ ok: false, exitCode: 2 });
    expect(runFitnessCheckEffect(root, { ref: 'HEAD', worktree: true, preset: 'standard' }))
      .toMatchObject({ ok: false, exitCode: 2 });
    expect(runFitnessCheckEffect(root, { preset: 'unknown-preset' }))
      .toMatchObject({ ok: false, exitCode: 2 });

    // Preset standard passes on valid multi-commit repo
    const stdRes = runFitnessCheckEffect(root, { preset: 'standard', json: true });
    if (!stdRes.ok) throw new Error(stdRes.error);
    expect(stdRes.exitCode).toBe(0);
    expect(JSON.parse(stdRes.document)).toMatchObject({
      schema_version: ARCH_FITNESS_REPORT_SCHEMA,
      policy_source: 'preset:standard',
      verdict: 'pass',
    });

    // Write default policy at .ai/harness/fitness.yaml with measure-budget + diff-impact-guard
    fixtureWrite(root, DEFAULT_FITNESS_POLICY_PATH, [
      `schemaVersion: "${ARCH_FITNESS_POLICY_SCHEMA}"`,
      'name: fixture-policy',
      'rules:',
      '  - id: forbid-consumer-to-module',
      '    name: Forbid consumer importing module',
      '    kind: measure-budget',
      '    severity: error',
      '    forbiddenEdges:',
      '      - from: consumer',
      '        to: module',
      '  - id: block-dropped-relations',
      '    name: Block removed relations between surviving nodes',
      '    kind: diff-impact-guard',
      '    severity: error',
      '    impactKinds:',
      '      - relation_removed',
      '',
    ].join('\n'));

    // Without --measure and --base, both rules are unavailable -> verdict error (exit 2)
    const unavailRes = runFitnessCheckEffect(root, { json: true });
    if (!unavailRes.ok) throw new Error(unavailRes.error);
    expect(unavailRes.exitCode).toBe(2);
    expect(JSON.parse(unavailRes.document).verdict).toBe('error');

    // With real measure.ts report + --base, both rules evaluate and report findings (exit 1)
    const evalRes = runFitnessCheckEffect(root, { measure: measurePath, base: baseSha, json: true });
    if (!evalRes.ok) throw new Error(evalRes.error);
    expect(evalRes.exitCode).toBe(1);
    const report = JSON.parse(evalRes.document);
    expect(report.policy_source).toBe(DEFAULT_FITNESS_POLICY_PATH);
    expect(report.verdict).toBe('findings');
    expect(report.rules).toEqual([
      expect.objectContaining({ id: 'forbid-consumer-to-module', status: 'findings', count: 1 }),
      expect.objectContaining({ id: 'block-dropped-relations', status: 'findings', count: 1 }),
    ]);

    // A measure report produced for headSha must be rejected when evaluating baseSha (exit 2).
    const mismatchRes = runFitnessCheckEffect(root, { measure: measurePath, ref: baseSha, json: true });
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.exitCode).toBe(2);
    if (!mismatchRes.ok) expect(mismatchRes.error).toContain('fitness_measure_commit_mismatch');

    expect(() => evaluateArchitectureFitness({
      context: makeContext({ commit: '3'.repeat(40) }),
      policy: parseFitnessPolicy({
        schemaVersion: ARCH_FITNESS_POLICY_SCHEMA,
        rules: [{ id: 'loc', name: 'LOC', kind: 'measure-budget', severity: 'error', maxModuleLoc: 500 }],
      }),
      policySource: 'test.yaml',
      measure: {
        schema: 'archimap-measure/v1',
        head: '4'.repeat(40),
        modules: [{ id: 'orders', files: 1, loc: 10, self: 0 }],
        edges: [],
        unresolved: { count: 0, examples: [] },
        overlaps: { total: 0, examples: [] },
        model: { uncoveredNodes: [], unknownNodes: [], duplicateNodes: [], undocumentedNodes: [] },
      },
    })).toThrow(/fitness_measure_commit_mismatch/);
  }, 60_000);
});
