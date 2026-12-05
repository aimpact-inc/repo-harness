import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  ALL_REFACTOR_DECISION_KINDS,
  PROJECTION_WRITER_DEFAULT_BRANCH,
  REF_IMPACT_BATCH_UNAVAILABLE_REASONS,
  REFACTOR_DECISION_STATUSES,
} from 'archctx-contracts';

const DESKTOP_ROOT = resolve(import.meta.dir, '..');
const DEFAULT_SOURCE = resolve(DESKTOP_ROOT, '..', 'repo-harness');
const CONTRACTS_ROOT = join(DESKTOP_ROOT, 'app', 'contracts');
const MANIFEST_PATH = join(CONTRACTS_ROOT, 'MANIFEST.json');
const TOKENS_DEST = join(DESKTOP_ROOT, 'app', 'theme', 'tokens.json');

/** Exact 49 core contract/decoder modules consumed by Operator UI. */
const SEED_CORE_FILES = [
  'architecture/module-view.ts',
  'board/advisor-boss-commands.ts',
  'board/advisor-seat.ts',
  'board/advisor-turn-state.ts',
  'board/agents-settings.ts',
  'board/attention.ts',
  'board/board.ts',
  'board/desk.ts',
  'board/parents.ts',
  'board/plan-block.ts',
  'board/pull-requests.ts',
  'board/quota.ts',
  'board/recommended-models.ts',
  'board/seat-launch.ts',
  'board/seat-overrides.ts',
  'board/seat-pool.ts',
  'board/seat-routing.ts',
  'board/seats-settings.ts',
  'ci/rule-candidates.ts',
  'ci/rule-prompt.ts',
  'ci/test-report.ts',
  'decision/notify-relay-record.ts',
  'dev-activity/decode.ts',
  'dev-activity/types.ts',
  'evidence/is-record.ts',
  'fleet/task-message-order.ts',
  'operator/antigravity-acp.ts',
  'operator/architecture-map.ts',
  'operator/architecture.ts',
  'operator/board-read.ts',
  'operator/bot-access.ts',
  'operator/docs.ts',
  'operator/execution-state.ts',
  'operator/notify-status.ts',
  'operator/repositories.ts',
  'operator/rules.ts',
  'operator/runtime-capture.ts',
  'operator/runtime-status.ts',
  'operator/slack-review.ts',
  'operator/task-messages.ts',
  'operator/tests.ts',
  'operator/worktree-cleanup-plan.ts',
  'operator/worktree-cleanup.ts',
  'public-projections/worktrees.ts',
  'review/module-review-prompt.ts',
  'setup/cli-inventory.ts',
  'setup/decode.ts',
  'setup/types.ts',
  'skill-surface/plugin-manifest.ts',
  'tools/catalog.ts',
] as const;

interface Manifest {
  readonly schema: 1;
  readonly source_commit: string | null;
  readonly files: Readonly<Record<string, string>>;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseArgs(argv: readonly string[]): { mode: 'write' | 'check'; source: string } {
  let mode: 'write' | 'check' | null = null;
  let source = DEFAULT_SOURCE;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--write') mode = 'write';
    else if (arg === '--check') mode = 'check';
    else if (arg === '--source' && argv[i + 1]) source = resolve(argv[++i]!);
    else if (arg.startsWith('--source=')) source = resolve(arg.slice('--source='.length));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (mode === null) throw new Error('Specify --write or --check');
  return { mode, source };
}

function collectFiles(sourceRoot: string): Map<string, Buffer> {
  const coreRoot = join(sourceRoot, 'src', 'core');
  const queue = SEED_CORE_FILES.map(rel => join(coreRoot, rel));
  const collected = new Map<string, Buffer>();
  const visited = new Set<string>();

  while (queue.length > 0) {
    const abs = queue.pop()!;
    if (visited.has(abs)) continue;
    visited.add(abs);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`Missing source contract file: ${abs}`);
    }
    const raw = readFileSync(abs);
    const text = raw.toString('utf8');
    const relFromRoot = relative(sourceRoot, abs);
    for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]\s*\)?/gu)) {
      const spec = match[1]!;
      if (spec.startsWith('node:')) {
        throw new Error(`Forbidden node: import in synced contract ${relFromRoot}: ${spec}`);
      }
      if (spec.startsWith('.')) {
        const resolved = resolve(dirname(abs), spec);
        const target = existsSync(resolved) && statSync(resolved).isFile()
          ? resolved
          : `${resolved}.ts`;
        if (!target.startsWith(`${coreRoot}/`) && !target.startsWith(`${join(sourceRoot, 'assets')}/`) && target !== join(sourceRoot, 'package.json')) {
          throw new Error(`Contract ${relFromRoot} imports outside src/core, assets, or package.json: ${spec}`);
        }
        if (target === join(sourceRoot, 'package.json')) {
          collected.set('package.json', readFileSync(target));
        } else {
          queue.push(target);
          if (target.endsWith('.mjs')) {
            const dts = target.replace(/\.mjs$/u, '.d.mts');
            if (existsSync(dts) && statSync(dts).isFile()) {
              queue.push(dts);
            }
          }
        }
      }
    }
    collected.set(relFromRoot.replaceAll('\\', '/'), raw);
  }

  const tokensPath = join(sourceRoot, 'docs', 'design', 'operator-console', 'design-system', 'tokens.json');
  if (!existsSync(tokensPath)) throw new Error(`Missing tokens.json at ${tokensPath}`);
  collected.set('tokens.json', readFileSync(tokensPath));

  const skillCmdsPath = join(sourceRoot, 'assets', 'skill-commands', 'manifest.json');
  if (!existsSync(skillCmdsPath)) throw new Error(`Missing skill-commands manifest at ${skillCmdsPath}`);
  collected.set('assets/skill-commands/manifest.json', readFileSync(skillCmdsPath));

  const valuesSource = [
    '// Generated by scripts/sync-contracts.ts from archctx-contracts — do not edit by hand.',
    'import type { RefImpactBatchUnavailableReason } from "../../node_modules/archctx-contracts/src/ref-impact";',
    'import type { RefactorDecisionStatus } from "../../node_modules/archctx-contracts/src/refactor-constants";',
    'import type { ALL_REFACTOR_DECISION_KINDS as UpstreamRefactorDecisionKinds } from "../../node_modules/archctx-contracts/src/refactor-v2";',
    '',
    `export const PROJECTION_WRITER_DEFAULT_BRANCH = ${JSON.stringify(PROJECTION_WRITER_DEFAULT_BRANCH)} as const;`,
    `export const REF_IMPACT_BATCH_UNAVAILABLE_REASONS: readonly RefImpactBatchUnavailableReason[] = ${JSON.stringify(REF_IMPACT_BATCH_UNAVAILABLE_REASONS)} as const;`,
    `export const REFACTOR_DECISION_STATUSES: readonly RefactorDecisionStatus[] = ${JSON.stringify(REFACTOR_DECISION_STATUSES)} as const;`,
    `export const ALL_REFACTOR_DECISION_KINDS = ${JSON.stringify(ALL_REFACTOR_DECISION_KINDS)} as unknown as typeof UpstreamRefactorDecisionKinds;`,
    '',
  ].join('\n');
  collected.set('archctx-browser-values.ts', Buffer.from(valuesSource, 'utf8'));

  return collected;
}

function destinationFor(sourceRel: string): string {
  if (sourceRel === 'tokens.json') return TOKENS_DEST;
  if (sourceRel === 'archctx-browser-values.ts') return join(CONTRACTS_ROOT, 'archctx-browser-values.ts');
  if (sourceRel === 'package.json') return join(CONTRACTS_ROOT, 'package.json');
  if (sourceRel.startsWith('src/core/') || sourceRel.startsWith('assets/')) return join(CONTRACTS_ROOT, sourceRel);
  throw new Error(`Unexpected source path: ${sourceRel}`);
}

function readGitHead(sourceRoot: string): string | null {
  try {
    const proc = Bun.spawnSync(['git', '-C', sourceRoot, 'rev-parse', 'HEAD'], { stdout: 'pipe', stderr: 'ignore' });
    if (proc.exitCode === 0) return proc.stdout.toString('utf8').trim() || null;
  } catch { /* ignore */ }
  return null;
}

const { mode, source } = parseArgs(process.argv.slice(2));
const sourceFiles = collectFiles(source);

if (mode === 'write') {
  for (const managed of ['src', 'assets', 'archctx-browser-values.ts', 'package.json', 'MANIFEST.json']) {
    rmSync(join(CONTRACTS_ROOT, managed), { recursive: true, force: true });
  }
  const files: Record<string, string> = {};
  for (const rel of [...sourceFiles.keys()].sort()) {
    const bytes = sourceFiles.get(rel)!;
    const dest = destinationFor(rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    files[rel] = sha256(bytes);
  }
  const manifest: Manifest = { schema: 1, source_commit: readGitHead(source), files };
  mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Synced ${sourceFiles.size} contract files from ${source} (${manifest.source_commit?.slice(0, 8) ?? 'no-git'})`);
} else {
  if (!existsSync(MANIFEST_PATH)) throw new Error(`Missing manifest: ${MANIFEST_PATH}`);
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest;
  const expectedKeys = [...sourceFiles.keys()].sort();
  const actualKeys = Object.keys(manifest.files).sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)) {
    throw new Error(`Contract file set mismatch between ${source} and ${MANIFEST_PATH}`);
  }
  for (const rel of expectedKeys) {
    const sourceHash = sha256(sourceFiles.get(rel)!);
    const dest = destinationFor(rel);
    if (!existsSync(dest)) throw new Error(`Missing synced contract file: ${dest}`);
    const destHash = sha256(readFileSync(dest));
    if (sourceHash !== destHash || manifest.files[rel] !== destHash) {
      throw new Error(`Contract drift detected for ${rel} (run sync-contracts.ts --write --source ${source})`);
    }
  }
  console.log(`Contracts verified (${expectedKeys.length} files match ${source})`);
}
