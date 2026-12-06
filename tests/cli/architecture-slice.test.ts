import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { NativeContextExportV1 } from 'archctx-contracts';
import {
  ARCHITECTURE_SLICE_SCHEMA,
  SliceError,
  renderArchitectureSliceHtml,
  renderArchitectureSliceLlms,
  selectArchitectureSlice,
} from '../../src/core/architecture/module-view';
import { ARCHCTX_REQUIRED_VERSION } from '../../src/core/architecture/projection';
import type { ArchitectureProjectionPolicy } from '../../src/core/architecture/contracts';
import { exportArchitectureSlice } from '../../src/effects/architecture/slice-export';
import { buildArchitectureSliceCommand } from '../../src/cli/commands/architecture-slice';
import { commandEnvironment } from '../../src/cli/installer/command-environment';
import { MODULE_ID, fixtureCommit, fixtureGit, fixtureWrite, moduleRepository } from '../helpers/module-repository';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const policy: ArchitectureProjectionPolicy = {
  provider: 'archctx',
  applyMode: 'manual',
  requiredVersion: ARCHCTX_REQUIRED_VERSION,
  timeoutMs: 120_000,
};

function makeFixtureContext(overrides?: {
  alphaSummary?: string;
  alphaNotes?: string[];
  alphaSection3?: string;
}): NativeContextExportV1 {
  const commitSha = 'a'.repeat(40);
  const digest = `sha256:${'1'.repeat(64)}`;
  return {
    schemaVersion: 'archcontext.native-context-export/v1',
    profile: 'repo-harness/v1',
    snapshot: { source: 'ref', commitSha, treeOid: 'b'.repeat(40), validation: 'immutable-tree' },
    inputDigest: digest,
    inputs: [],
    allowedNodeKinds: ['capability', 'component', 'external-system'],
    contextBudgetBytes: 12288,
    model: {
      layers: ['interface', 'core', 'storage'],
      nodes: [
        {
          id: 'capability.billing.invoicing',
          kind: 'capability',
          name: 'Invoicing',
          status: 'active',
          layer: 'interface',
          summary: overrides?.alphaSummary ?? 'Issue customer invoices.',
          responsibilities: ['Generate monthly invoices.'],
          notes: overrides?.alphaNotes ?? ['Internal billing note.'],
          source: {
            include: ['src/billing/**'],
            exclude: ['src/billing/legacy/**'],
            entrypoints: [{
              id: 'entrypoint.billing.issue',
              path: 'src/billing/issue.ts',
              symbols: [{ name: 'issueInvoice', sinks: [{ id: 'sink.billing.calc', path: 'src/billing/calc.ts', symbol: 'compute' }] }],
            }],
          },
          extensions: { verification: ['bun test tests/billing.test.ts'] },
        },
        {
          id: 'component.billing.calculator',
          kind: 'component',
          name: 'Tax Calculator',
          status: 'active',
          layer: 'core',
          parent: 'capability.billing.invoicing',
          summary: 'Compute line-item tax.',
          responsibilities: ['Apply regional tax rates.'],
          notes: ['Calculator note.'],
          source: { include: ['src/billing/calc.ts'] },
        },
        {
          id: 'component.billing.rounding',
          kind: 'component',
          name: 'Rounding Helper',
          status: 'active',
          layer: 'core',
          parent: 'component.billing.calculator',
          summary: 'Round currency amounts deterministically.',
        },
        {
          id: 'capability.payments.ledger',
          kind: 'capability',
          name: 'Payments Ledger',
          status: 'active',
          layer: 'storage',
          summary: 'Persist settlement entries.',
          responsibilities: ['Record immutable ledger postings.'],
          notes: ['Sensitive ledger operational note.'],
          source: { include: ['src/payments/**'] },
          extensions: { verification: ['bun test tests/payments.test.ts'] },
        },
        {
          id: 'component.payments.writer',
          kind: 'component',
          name: 'Ledger Writer',
          status: 'active',
          layer: 'storage',
          parent: 'capability.payments.ledger',
          summary: 'Write postings to storage.',
        },
        {
          id: 'capability.admin.audit',
          kind: 'capability',
          name: 'Admin Audit',
          status: 'active',
          layer: 'storage',
          summary: 'Store compliance audit logs.',
          notes: ['Admin-only audit note.'],
        },
      ],
      relations: [
        {
          id: 'relation.billing.calc',
          kind: 'calls',
          source: 'capability.billing.invoicing',
          target: 'component.billing.calculator',
          intent: 'Calculate totals for an invoice.',
        },
        {
          id: 'relation.billing.payments',
          kind: 'writes-to',
          source: 'capability.billing.invoicing',
          target: 'capability.payments.ledger',
          intent: 'Record an issued invoice in the ledger.',
        },
        {
          id: 'relation.payments.audit',
          kind: 'emits-to',
          source: 'capability.payments.ledger',
          target: 'capability.admin.audit',
          intent: 'Emit settlement audit event.',
        },
      ],
      flows: [
        {
          id: 'flow.billing.issue',
          capabilityId: 'capability.billing.invoicing',
          name: 'Issue Invoice Flow',
          applicability: 'required',
          participants: [
            { id: 'invoicing', nodeId: 'capability.billing.invoicing' },
            { id: 'calc', nodeId: 'component.billing.calculator' },
          ],
          steps: [
            { id: 'step.calc', from: 'invoicing', to: 'calc', label: 'Compute subtotal and tax' },
          ],
          outcomes: [
            { id: 'ok', kind: 'success', label: 'Invoice issued', steps: [], terminal: { participant: 'invoicing', label: 'done' } },
          ],
        },
        {
          id: 'flow.payments.settle',
          capabilityId: 'capability.payments.ledger',
          name: 'Settle Payment Flow',
          applicability: 'required',
          participants: [
            { id: 'ledger', nodeId: 'capability.payments.ledger' },
            { id: 'audit', nodeId: 'capability.admin.audit' },
          ],
          steps: [
            { id: 'step.audit', from: 'ledger', to: 'audit', label: 'Write audit entry' },
          ],
          outcomes: [],
        },
      ],
      sourcePaths: { nodes: {}, relations: {}, flows: {} },
    },
    capabilityProfiles: [
      {
        nodeId: 'capability.billing.invoicing',
        status: 'active',
        domain: 'billing',
        name: 'Invoicing',
        modulePath: 'docs/architecture/modules/billing/invoicing.md',
        contractFiles: { agents: 'AGENTS.md', claude: 'CLAUDE.md' },
        includeAnchors: ['src/billing'],
        lspProfile: 'typescript-lsp',
        verification: ['bun test tests/billing.test.ts'],
        directChildNodeIds: ['component.billing.calculator'],
        componentNodeIds: ['component.billing.calculator', 'component.billing.rounding'],
      },
      {
        nodeId: 'capability.payments.ledger',
        status: 'active',
        domain: 'payments',
        name: 'Payments Ledger',
        modulePath: 'docs/architecture/modules/payments/ledger.md',
        contractFiles: { agents: 'AGENTS.md', claude: 'CLAUDE.md' },
        includeAnchors: ['src/payments'],
        lspProfile: 'typescript-lsp',
        verification: ['bun test tests/payments.test.ts'],
        directChildNodeIds: ['component.payments.writer'],
        componentNodeIds: ['component.payments.writer'],
      },
      {
        nodeId: 'capability.admin.audit',
        status: 'active',
        domain: 'admin',
        name: 'Admin Audit',
        modulePath: 'docs/architecture/modules/admin/audit.md',
        contractFiles: { agents: 'AGENTS.md', claude: 'CLAUDE.md' },
        includeAnchors: ['src/admin'],
        lspProfile: 'typescript-lsp',
        verification: [],
        directChildNodeIds: [],
        componentNodeIds: [],
      },
    ],
    contracts: [],
    documents: [
      {
        path: 'docs/architecture/modules/billing/invoicing.md',
        targetId: 'target.billing',
        capabilityNodeIds: ['capability.billing.invoicing'],
        presence: 'present',
        markerState: 'present',
        humanRegions: [],
        section3: {
          state: 'present',
          heading: { text: '## 3. Decisions', range: { startByte: 0, endByte: 15, startLine: 1, endLine: 1 } },
          bodyRanges: [],
          body: overrides?.alphaSection3 ?? 'Use integer cents for invoice totals.',
        },
        backlog: { state: 'absent', heading: null, bodyRanges: [], body: null },
      },
      {
        path: 'docs/architecture/modules/payments/ledger.md',
        targetId: 'target.payments',
        capabilityNodeIds: ['capability.payments.ledger'],
        presence: 'present',
        markerState: 'present',
        humanRegions: [],
        section3: {
          state: 'present',
          heading: { text: '## 3. Decisions', range: { startByte: 0, endByte: 15, startLine: 1, endLine: 1 } },
          bodyRanges: [],
          body: 'Ledger entries are append-only.',
        },
        backlog: { state: 'absent', heading: null, bodyRanges: [], body: null },
      },
    ],
    decisions: [
      {
        id: 'adr-001',
        title: 'Store money in minor units',
        status: 'accepted',
        decidedAt: '2026-01-10',
        appliesTo: ['capability.billing.invoicing', 'capability.payments.ledger'],
        supersedes: [],
        path: 'docs/adr/001-money.md',
      },
      {
        id: 'adr-002',
        title: 'Retain audit logs for seven years',
        status: 'accepted',
        decidedAt: '2026-02-01',
        appliesTo: ['capability.admin.audit'],
        supersedes: [],
        path: 'docs/adr/002-audit.md',
      },
    ],
  };
}

describe('selectArchitectureSlice', () => {
  test('selects by domain and capability with recursive parent descendants and default name-only redaction', () => {
    const context = makeFixtureContext();
    const slice = selectArchitectureSlice(context, { domains: ['billing'] });

    expect(slice.schema_version).toBe(ARCHITECTURE_SLICE_SCHEMA);
    expect(slice.snapshot).toEqual({ source: 'ref', commit: 'a'.repeat(40), input_digest: `sha256:${'1'.repeat(64)}` });
    expect(slice.layers).toEqual(['interface', 'core']);
    expect(slice.nodes.map((node) => node.id)).toEqual([
      'capability.billing.invoicing',
      'component.billing.calculator',
      'component.billing.rounding',
    ]);
    // Cross-boundary relation to payments produces a strictly redacted external node.
    expect(slice.external_nodes).toEqual([
      { id: 'capability.payments.ledger', kind: 'capability', name: 'Payments Ledger', redacted: true },
    ]);
    expect(Object.keys(slice.external_nodes[0]!)).toEqual(['id', 'kind', 'name', 'redacted']);
    expect(slice.edges.map((edge) => ({ id: edge.id, cross: edge.cross_boundary }))).toEqual([
      { id: 'relation.billing.calc', cross: false },
      { id: 'relation.billing.payments', cross: true },
    ]);
    // Only ADRs applying to selected nodes are retained.
    expect(slice.decisions.map((d) => d.id)).toEqual(['adr-001']);
    expect(slice.flows.map((f) => f.id)).toEqual(['flow.billing.issue']);
  });

  test('applies omit, name-only, and non-recursive 1-hop include reference policies', () => {
    const context = makeFixtureContext();

    const omitted = selectArchitectureSlice(context, { capabilities: ['capability.billing.invoicing'], references: 'omit' });
    expect(omitted.external_nodes).toEqual([]);
    expect(omitted.edges.map((e) => e.id)).toEqual(['relation.billing.calc']);

    const included = selectArchitectureSlice(context, { capabilities: ['capability.billing.invoicing'], references: 'include' });
    expect(included.external_nodes).toEqual([]);
    // 1-hop pulls payments.ledger, but NOT 2-hop admin.audit or payments.writer.
    expect(included.nodes.map((n) => n.id)).toEqual([
      'capability.billing.invoicing',
      'capability.payments.ledger',
      'component.billing.calculator',
      'component.billing.rounding',
    ]);
    expect(included.edges.map((e) => e.id)).toEqual(['relation.billing.calc', 'relation.billing.payments']);
  });

  test('hard-excludes a node and its descendants, overriding domain selection and references include', () => {
    const context = makeFixtureContext();
    const slice = selectArchitectureSlice(context, {
      domains: ['billing'],
      exclude: ['component.billing.calculator', 'capability.payments.ledger'],
      references: 'include',
    });

    // Calculator and its child rounding are excluded; payments.ledger is NOT pulled in by include.
    expect(slice.nodes.map((n) => n.id)).toEqual(['capability.billing.invoicing']);
    expect(slice.external_nodes).toEqual([]);
    expect(slice.edges).toEqual([]);
    expect(slice.decisions[0]!.applies_to).toEqual(['capability.billing.invoicing']);
  });

  test('omits fields and sections listed in hide', () => {
    const context = makeFixtureContext();
    const slice = selectArchitectureSlice(context, {
      capabilities: ['capability.billing.invoicing'],
      hide: ['source', 'notes', 'verification', 'section3', 'flows', 'decisions'],
    });

    const invoicing = slice.nodes.find((n) => n.id === 'capability.billing.invoicing')!;
    expect(invoicing.source).toBeUndefined();
    expect(invoicing.entrypoints).toBeUndefined();
    expect(invoicing.notes).toBeUndefined();
    expect(invoicing.verification).toBeUndefined();
    expect(invoicing.section3).toBeUndefined();
    expect(slice.flows).toEqual([]);
    expect(slice.decisions).toEqual([]);
  });

  test('fails closed on unknown selectors, invalid options, and empty slice', () => {
    const context = makeFixtureContext();
    expect(() => selectArchitectureSlice(context, { capabilities: ['capability.missing.one'] }))
      .toThrow(SliceError);
    try {
      selectArchitectureSlice(context, { capabilities: ['capability.missing.one'] });
    } catch (error) {
      expect((error as SliceError).code).toBe('slice_selector_unknown');
    }

    try {
      selectArchitectureSlice(context, { domains: ['nonexistent'] });
      throw new Error('expected throw');
    } catch (error) {
      expect((error as SliceError).code).toBe('slice_selector_unknown');
    }

    try {
      selectArchitectureSlice(context, { references: 'bogus' as never });
      throw new Error('expected throw');
    } catch (error) {
      expect((error as SliceError).code).toBe('slice_option_invalid');
    }

    try {
      selectArchitectureSlice(context, { hide: ['bogus' as never] });
      throw new Error('expected throw');
    } catch (error) {
      expect((error as SliceError).code).toBe('slice_option_invalid');
    }

    try {
      selectArchitectureSlice(context, {
        capabilities: ['capability.billing.invoicing'],
        exclude: ['capability.billing.invoicing'],
      });
      throw new Error('expected throw');
    } catch (error) {
      expect((error as SliceError).code).toBe('slice_empty');
    }
  });
});

describe('renderArchitectureSliceLlms', () => {
  test('renders compact bootstrap index and full scoped markdown while respecting hide', () => {
    const context = makeFixtureContext();
    const slice = selectArchitectureSlice(context, {
      domains: ['billing'],
      title: 'Billing Context',
      audience: 'worker-billing',
    });

    const compact = renderArchitectureSliceLlms(slice, 'compact');
    expect(compact).toContain('# Billing Context');
    expect(compact).toContain('- Audience: worker-billing');
    expect(compact).toContain('- capability.billing.invoicing (billing, interface, active): Issue customer invoices. [doc: docs/architecture/modules/billing/invoicing.md]');
    expect(compact).toContain('capability.billing.invoicing -> capability.payments.ledger (writes-to)');
    expect(compact).not.toContain('Use integer cents for invoice totals.');

    const full = renderArchitectureSliceLlms(slice, 'full');
    expect(full).toContain('#### Responsibilities');
    expect(full).toContain('src/billing/**');
    expect(full).toContain('entrypoint.billing.issue');
    expect(full).toContain('Tax Calculator');
    expect(full).toContain('Compute subtotal and tax');
    expect(full).toContain('Store money in minor units');
    expect(full).toContain('Use integer cents for invoice totals.');

    const hiddenSlice = selectArchitectureSlice(context, {
      domains: ['billing'],
      hide: ['source', 'section3', 'notes', 'flows', 'decisions'],
    });
    const fullHidden = renderArchitectureSliceLlms(hiddenSlice, 'full');
    expect(fullHidden).not.toContain('src/billing/**');
    expect(fullHidden).not.toContain('Use integer cents');
    expect(fullHidden).not.toContain('Internal billing note');
    expect(fullHidden).not.toContain('Compute subtotal and tax');
    expect(fullHidden).not.toContain('Store money in minor units');
  });

  test('rejects rendered llms output containing a secret pattern (including raw tab-separated headers)', () => {
    const clean = selectArchitectureSlice(makeFixtureContext(), { domains: ['billing'] });
    const leakySlice = {
      ...clean,
      nodes: clean.nodes.map((node, idx) => (idx === 0 ? { ...node, notes: ['Authorization:\tBearer abcdef1234567890'] } : node)),
    };
    try {
      renderArchitectureSliceLlms(leakySlice, 'full');
      throw new Error('expected slice_secret_detected');
    } catch (error) {
      expect(error).toBeInstanceOf(SliceError);
      expect((error as SliceError).code).toBe('slice_secret_detected');
    }

    const leakyContext = makeFixtureContext({ alphaNotes: ['leaked token ghp_1234567890abcdefghij123456'] });
    try {
      selectArchitectureSlice(leakyContext, { domains: ['billing'] });
      throw new Error('expected slice_secret_detected');
    } catch (error) {
      expect(error).toBeInstanceOf(SliceError);
      expect((error as SliceError).code).toBe('slice_secret_detected');
    }
  });
});

describe('renderArchitectureSliceHtml', () => {
  test('renders deterministic self-contained HTML with SVG lanes, redacted badges, and canonical archslice-meta', () => {
    const context = makeFixtureContext();
    const slice = selectArchitectureSlice(context, {
      domains: ['billing'],
      title: 'Partner Billing View',
      audience: 'partner',
    });

    const html1 = renderArchitectureSliceHtml(slice);
    const html2 = renderArchitectureSliceHtml(slice);
    expect(html1).toBe(html2);
    expect(html1.startsWith('<!doctype html>')).toBe(true);
    expect(html1).toContain('<svg class="graph"');
    expect(html1).toContain('data-lane="interface"');
    expect(html1).toContain('data-lane="core"');
    expect(html1).toContain('data-lane="external"');
    expect(html1).toContain('REDACTED');
    expect(html1).toContain('id="slice-search"');
    expect(html1).toContain('id="flow-walkthrough"');

    const match = /<script type="application\/json" id="archslice-meta">([\s\S]*?)<\/script>/.exec(html1);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![1]!);
    expect(parsed.schema_version).toBe(ARCHITECTURE_SLICE_SCHEMA);
    expect(parsed.external_nodes).toEqual([
      { id: 'capability.payments.ledger', kind: 'capability', name: 'Payments Ledger', redacted: true },
    ]);
  });

  test('escapes HTML text and </script> inside archslice-meta to prevent XSS/script breakout', () => {
    const payload = '<img src=x onerror="alert(1)"> </script><script>alert(2)</script>';
    const context = makeFixtureContext({ alphaSummary: payload, alphaSection3: payload });
    const slice = selectArchitectureSlice(context, {
      domains: ['billing'],
      title: 'Title <script>bad</script> & "quotes"',
      audience: "partner's <team>",
    });

    const html = renderArchitectureSliceHtml(slice);
    expect(html).not.toContain('<script>bad</script>');
    expect(html).not.toContain('<script>alert(2)</script>');
    expect(html).toContain('&lt;script&gt;bad&lt;/script&gt; &amp; &quot;quotes&quot;');
    expect(html).toContain('partner&#39;s &lt;team&gt;');

    const match = /<script type="application\/json" id="archslice-meta">([\s\S]*?)<\/script>/.exec(html);
    expect(match).not.toBeNull();
    expect(match![1]).toContain('<\\/script>');
    const parsed = JSON.parse(match![1]!);
    expect(parsed.nodes[0].summary).toBe(payload);
  });

  test('rejects HTML output containing a secret pattern (including tab-separated header before JSON serialization)', () => {
    const clean = selectArchitectureSlice(makeFixtureContext(), { domains: ['billing'] });
    const tabSecretSlice = {
      ...clean,
      nodes: clean.nodes.map((node, idx) => (idx === 0 ? { ...node, section3: 'Authorization:\tBearer abcdef1234567890' } : node)),
    };
    try {
      renderArchitectureSliceHtml(tabSecretSlice);
      throw new Error('expected slice_secret_detected');
    } catch (error) {
      expect(error).toBeInstanceOf(SliceError);
      expect((error as SliceError).code).toBe('slice_secret_detected');
    }

    const leakyContext = makeFixtureContext({ alphaSection3: 'Authorization:\tBearer abcdef1234567890' });
    try {
      selectArchitectureSlice(leakyContext, { domains: ['billing'] });
      throw new Error('expected slice_secret_detected');
    } catch (error) {
      expect(error).toBeInstanceOf(SliceError);
      expect((error as SliceError).code).toBe('slice_secret_detected');
    }
  });
});

describe('exportArchitectureSlice (real Git repository fixture)', () => {
  function validRepo(): string {
    const root = realpathSync(moduleRepository());
    roots.push(root);
    return root;
  }

  test('exports llms, html, and json from HEAD and writes atomically with --out', () => {
    const root = validRepo();
    const head = fixtureGit(root, ['rev-parse', 'HEAD']);

    const llms = exportArchitectureSlice(root, { capabilities: [MODULE_ID], format: 'llms' }, { policy });
    expect(llms.ok).toBe(true);
    if (!llms.ok) throw new Error(llms.error);
    expect(llms.exitCode).toBe(0);
    expect(llms.output).toContain(MODULE_ID);
    expect(llms.output).toContain(head);

    const outRel = 'out/nested/slice.html';
    const htmlWrite = exportArchitectureSlice(root, {
      capabilities: [MODULE_ID],
      format: 'html',
      title: 'Test Module Slice',
      out: outRel,
    }, { policy });
    expect(htmlWrite.ok).toBe(true);
    if (!htmlWrite.ok) throw new Error(htmlWrite.error);
    const outAbs = join(root, outRel);
    expect(htmlWrite.path).toBe(outAbs);
    expect(htmlWrite.output).toBe(`wrote ${htmlWrite.bytes} bytes to ${outAbs}\n`);
    expect(existsSync(outAbs)).toBe(true);
    const written = readFileSync(outAbs, 'utf8');
    expect(Buffer.byteLength(written, 'utf8')).toBe(htmlWrite.bytes);
    expect(written).toContain('<!doctype html>');
    expect(written).toContain('Test Module Slice');
    // Atomic rename leaves no sibling temporary file behind.
    expect(readdirSync(join(root, 'out/nested'))).toEqual(['slice.html']);

    // --worktree reads uncommitted section3 edits without requiring a commit.
    fixtureWrite(root, 'docs/architecture/modules/test/module.md',
      '## 1. Generated summary\nCommitted summary.\n\n## 3. Decisions\nUncommitted worktree rationale.\n');
    const worktreeFull = exportArchitectureSlice(root, { capabilities: [MODULE_ID], format: 'llms-full', worktree: true }, { policy });
    expect(worktreeFull.ok).toBe(true);
    if (!worktreeFull.ok) throw new Error(worktreeFull.error);
    expect(worktreeFull.output).toContain('Uncommitted worktree rationale.');
    expect(worktreeFull.output).toContain(`- Snapshot: worktree @ ${head}`);
  });

  test('fails closed on invalid ref, conflicting --ref + --worktree, and secret in JSON', () => {
    const root = validRepo();

    const both = exportArchitectureSlice(root, { ref: 'HEAD', worktree: true }, { policy });
    expect(both).toEqual({ ok: false, exitCode: 2, error: 'slice_option_invalid: cannot specify both --ref and --worktree' });

    const badRef = exportArchitectureSlice(root, { ref: 'no-such-ref-xyz' }, { policy });
    expect(badRef).toEqual({ ok: false, exitCode: 2, error: 'slice_ref_invalid: no-such-ref-xyz' });

    const flagRef = exportArchitectureSlice(root, { ref: '--all' }, { policy });
    expect(flagRef).toEqual({ ok: false, exitCode: 2, error: 'slice_ref_invalid: --all' });

    // Commit a tab-separated credential header into section3 and verify JSON & HTML exports both fail closed.
    fixtureWrite(root, 'docs/architecture/modules/test/module.md',
      '## 1. Generated summary\nCommitted summary.\n\n## 3. Decisions\nAuthorization:\tBearer abcdef1234567890\n');
    fixtureCommit(root);
    for (const format of ['json', 'html'] as const) {
      const secretExport = exportArchitectureSlice(root, { capabilities: [MODULE_ID], format }, { policy });
      expect(secretExport.ok).toBe(false);
      if (secretExport.ok) throw new Error('expected failure');
      expect(secretExport.exitCode).toBe(2);
      expect(secretExport.error).toContain('slice_secret_detected');
    }
  });

  test('buildArchitectureSliceCommand declares both environment and registers expected options', () => {
    const cmd = buildArchitectureSliceCommand();
    expect(cmd.name()).toBe('slice');
    expect(commandEnvironment(cmd)).toBe('both');
    const longFlags = cmd.options.map((opt) => opt.long);
    expect(longFlags).toEqual(expect.arrayContaining([
      '--capability',
      '--domain',
      '--exclude',
      '--references',
      '--hide',
      '--format',
      '--title',
      '--audience',
      '--ref',
      '--worktree',
      '--out',
    ]));
  });
});
