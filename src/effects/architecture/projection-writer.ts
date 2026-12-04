import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECTION_WRITER_DEFAULT_BRANCH, type ProjectionPublishStatusV1 } from 'archctx-contracts';
import type { ArchitectureProjectionPolicy } from '../../core/architecture/contracts';
import {
  ARCHCTX_REQUIRED_VERSION,
  PROJECTION_VERIFIED_STATE_PROTOCOL,
  classifyArchitectureFreshness,
  decodeProjectionPublishWindowState,
  decodeProjectionVerifiedPublishState,
  defaultProjectionPublishWindowState,
  defaultProjectionVerifiedPublishState,
  evaluateProjectionPublishWindow,
  extractProjectionPublishBaseSha,
  extractProjectionPublishWorktreePath,
  parseProjectionPublishRunCompletion,
  parseProjectionPublishStatusCoverage,
  readArchitectureProjectionPolicy,
  recordProjectionPublishWindowSuccess,
  resolveProjectionPublishWindowConfig,
  shouldBypassPublishWindowForFreshness,
  statusShowsAppliedPartialForBase,
  summarizeArchitectureRender,
  summarizeProjectionPublishEnvelope,
  type ArchitectureFreshness,
  type ProjectionPublishEnvelopeSummary,
  type ProjectionPublishWindowConfig,
  type ProjectionPublishWindowStateV1,
  type ProjectionVerifiedPublishStateV1,
} from '../../core/architecture/projection';
import { publishFileByRename } from '../atomic-append';
import { gitExecFileSync, gitSpawnSync } from '../git/runner';
import { runProcess } from '../process-runner';
import { isRepoHarnessSourceCheckout } from '../source-checkout';
import {
  ArchctxClient,
  architectureProjectionRequest,
  assertSafeCodeGraphDestination,
  bootstrapWorktreeCodeGraph,
  indexPackageLocalCodeGraph,
  resolveCompatibleNodeRuntime,
  resolvePackageLocalArchctx,
  runArchitectureProjection,
} from './archctx-provider';
import { readRenderClockStart } from './architecture-read';
import { DEFAULT_GLOBAL_ARCHITECTURE } from './projection-config';

const FOLLOW_INTERVAL_MS = 300_000;
/** EX_TEMPFAIL: the supervisor restarts the writer on a non-zero exit, now with the new code. */
export const WRITER_RESTART_EXIT_CODE = 75;
const UPDATE_SCHEMA_VERSION = 'repo-harness.projection-writer-update/v1';
const PROJECTION_MANIFEST_PATH = 'docs/architecture/.projection-manifest.json';
const ARCHCONTEXT_MANIFEST_PATH = '.archcontext/manifest.yaml';
const WRITER_DEFAULT_REMOTE = 'origin';
const WRITER_DEFAULT_BASE = 'main';
const WRITER_CREDENTIAL_INCLUDE_FILE = 'repo-harness-credential.gitconfig';

/**
 * Repository policy only. archctx owns locking, rendering, Git writes and PR publication.
 * The writer accepts proven observed major changes; archctx still declines unprovable ones.
 * The owner's GO to merge the rolling PR is the acceptance.
 * `follow` runs one `once` publication per interval; the repo-harness loop updates the writer code first.
 */
const ARCHCTX_STDOUT_DRAIN_AFTER_EXIT_MS = 250;
const SHA_HEX_PATTERN = /^[0-9a-f]{40}$/;

export interface ProjectionRevalidationTarget {
  readonly baseSha: string;
  readonly publishedCommit: string | null;
}

export type ProjectionRevalidator = (target: ProjectionRevalidationTarget) => Promise<boolean> | boolean;

export interface ArchitectureWriterOptions {
  readonly baseSha?: string;
  readonly revalidateCoverage?: ProjectionRevalidator;
}

export function architectureWriterArgs(
  mode: string,
  stateDir: string | undefined,
  options: ArchitectureWriterOptions = {},
): string[] {
  if (!stateDir || !isAbsolute(stateDir)) throw new Error('ARCHCONTEXT_STATE_DIR must be an explicit absolute path for the shared writer state');
  if (!['status', 'once', 'follow'].includes(mode)) throw new Error('Usage: rh arch projection publish <status|once|follow>');
  if (options.baseSha !== undefined) {
    if (mode !== 'once') {
      throw new Error('--base-sha is supported only in once mode');
    }
    if (!SHA_HEX_PATTERN.test(options.baseSha)) {
      throw new Error(`Invalid --base-sha ${JSON.stringify(options.baseSha)}: expected 40-character lowercase hex SHA`);
    }
  }
  const target = ['--remote', 'origin', '--base', 'main'];
  return mode === 'status'
    ? ['projection', 'publish-status', ...target, '--json']
    : [
        'projection',
        'publish',
        ...target,
        '--branch',
        PROJECTION_WRITER_DEFAULT_BRANCH,
        '--publisher',
        'gh',
        '--accept-observed-major-change',
        '--json',
        ...(options.baseSha !== undefined ? ['--base-sha', options.baseSha] : []),
      ];
}

export type WriterCheckoutSync = { state: 'current' } | { state: 'updated'; from: string; to: string };

/** Lives in `node_modules`, so a removed dependency tree also removes the install proof. */
const INSTALL_MARKER = 'node_modules/.repo-harness-writer-install';

export class WriterUpdateFailure extends Error {
  constructor(message: string, readonly head: string | null, readonly target: string | null) { super(message); }
}

/**
 * The writer code is the checkout at `origin/main` with its dependencies installed for that commit.
 * archctx uses the checkout only as the Git repository: it renders in its own detached worktree
 * under ARCHCONTEXT_STATE_DIR, so moving this checkout's HEAD does not move the projection target.
 * `runningHead` is the commit the running process loaded. Any fast-forward or install returns
 * `updated`, because the process must restart to load the new code and dependencies.
 */
export function syncWriterCheckout(checkoutRoot: string, runningHead: string, bun: string): WriterCheckoutSync {
  const git = (args: string[]) => gitExecFileSync(['-C', checkoutRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const markerPath = join(checkoutRoot, INSTALL_MARKER);
  let head: string | null = null;
  let target: string | null = null;
  try {
    head = git(['rev-parse', 'HEAD']);
    git(['fetch', '--quiet', 'origin', 'main']);
    target = git(['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']);
    const installed = existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim() : null;
    // Local edits are unreviewed code: refuse them whether or not main moved.
    if (git(['status', '--porcelain']) !== '') throw new Error(`the writer checkout has local changes; it refuses to run or fast-forward ${checkoutRoot}`);
    if (head === target && installed === target && runningHead === target) return { state: 'current' };
    if (head !== target) {
      git(['merge', '--ff-only', '--quiet', target]);
      head = git(['rev-parse', 'HEAD']);
      // A checkout ahead of main merges as a no-op; it is not the main code.
      if (head !== target) throw new Error(`the writer checkout has commits that are not on origin/main; it refuses to run ${head}`);
    }
    if (installed !== target) {
      rmSync(markerPath, { force: true });
      const install = runProcess(bun, ['install', '--frozen-lockfile'], { cwd: checkoutRoot, timeoutMs: FOLLOW_INTERVAL_MS });
      if (install.status !== 0) throw new Error(`bun install --frozen-lockfile failed: ${(install.stderr || install.error || '').trim()}`);
      writeFileSync(markerPath, `${target}\n`);
    }
    return { state: 'updated', from: runningHead, to: target };
  } catch (error) {
    throw new WriterUpdateFailure((error instanceof Error ? error.message : String(error)).trim(), head, target);
  }
}

export interface FreshnessGateEvaluation {
  readonly wouldFail: boolean;
  readonly freshness: ArchitectureFreshness | 'error';
  readonly reason?: string;
  readonly baseSha?: string;
}

export type WriterPublishOutcome = number | { readonly exitCode: number; readonly stdout: string };

export interface FollowWriterPorts {
  /** Runs one publication and returns its exit code (or exit code + stdout JSON envelope). */
  readonly publishOnce: (options?: { readonly baseSha?: string }) => Promise<WriterPublishOutcome>;
  /** Reads pre-publish status JSON so already-processed outcomes can verify complete coverage. */
  readonly readPublishStatus?: () => Promise<WriterPublishOutcome>;
  /** Waits one interval; returns true when the process must stop. */
  readonly wait: () => Promise<boolean>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
  readonly windowConfig?: ProjectionPublishWindowConfig;
  readonly windowStatePath?: string;
  readonly verifiedStatePath?: string;
  readonly checkFreshness?: (now: Date) => Promise<FreshnessGateEvaluation> | FreshnessGateEvaluation;
  readonly revalidateCoverage?: ProjectionRevalidator;
  /** Recovers missing or partial writer CodeGraph state before retrying one publication. */
  readonly recoverCodeGraph?: (input: { readonly baseSha: string | null; readonly statusStdout?: string }) => Promise<boolean> | boolean;
}

function assertSafeWriterStatePath(target: string, label: string): void {
  const dir = dirname(target);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
    throw new Error(`${label} directory is not a regular directory: ${dir}`);
  }
  const fileStat = lstatSync(target, { throwIfNoEntry: false });
  if (fileStat !== undefined && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new Error(`${label} path is not a regular file: ${target}`);
  }
}

function stateScopedKey(identity: string): string {
  return createHash('sha256')
    .update(`${identity}\0${WRITER_DEFAULT_REMOTE}\0${WRITER_DEFAULT_BASE}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

const SYNCED_LOCAL_GIT_CONFIG_KEYS = [
  'user.name',
  'user.email',
  'user.signingkey',
  'commit.gpgsign',
  'gpg.format',
  'gpg.program',
  'gpg.openpgp.program',
  'gpg.x509.program',
  'gpg.ssh.program',
  'gpg.ssh.defaultKeyCommand',
  'gpg.ssh.allowedSignersFile',
  'core.sshCommand',
] as const;
const WRITER_RELATIVE_REMOTE_BASE_CONFIG_KEY = 'repo-harness.relativeRemoteBase';

function tryResolveGitDir(canonicalRepo: string): string | null {
  const res = gitSpawnSync(
    ['-C', canonicalRepo, 'rev-parse', '--git-dir'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (res.status !== 0) return null;
  const gitDir = res.stdout.trim();
  return gitDir.length > 0 ? realpathSync(resolve(canonicalRepo, gitDir)) : null;
}

function tryResolveGitCommonDir(canonicalRepo: string): string | null {
  const res = gitSpawnSync(
    ['-C', canonicalRepo, 'rev-parse', '--git-common-dir'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (res.status !== 0) return null;
  const commonDir = res.stdout.trim();
  return commonDir.length > 0 ? realpathSync(resolve(canonicalRepo, commonDir)) : null;
}

function resolveRepositoryIdentity(repoRoot: string): string {
  const canonicalRepo = realpathSync(repoRoot);
  return tryResolveGitCommonDir(canonicalRepo) ?? canonicalRepo;
}

function assertSafeDirectorySegment(stateReal: string, dir: string, label: string): void {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} is not a regular directory: ${dir}`);
  }
  if (!isSubpathWithin(stateReal, realpathSync(dir))) {
    throw new Error(`${label} escapes state directory: ${dir}`);
  }
}

function ensureSafeWriterDirectoryChain(stateDir: string, segments: readonly string[]): { readonly stateReal: string; readonly dir: string } {
  const existingState = lstatSync(stateDir, { throwIfNoEntry: false });
  if (existingState !== undefined && (existingState.isSymbolicLink() || !existingState.isDirectory())) {
    throw new Error(`projection writer state directory is not a regular directory: ${stateDir}`);
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const verifiedState = lstatSync(stateDir);
  if (verifiedState.isSymbolicLink() || !verifiedState.isDirectory()) {
    throw new Error(`projection writer state directory is not a regular directory: ${stateDir}`);
  }
  const stateReal = realpathSync(stateDir);
  let current = stateDir;
  for (const segment of segments) {
    current = join(current, segment);
    if (lstatSync(current, { throwIfNoEntry: false }) === undefined) {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    assertSafeDirectorySegment(stateReal, current, 'projection writer state path');
  }
  return { stateReal, dir: current };
}

function hasSafeInitializedWriterRepo(stateReal: string, writerRepoDir: string): boolean {
  if (lstatSync(writerRepoDir, { throwIfNoEntry: false }) === undefined) return false;
  assertSafeDirectorySegment(stateReal, writerRepoDir, 'projection writer repository path');
  const gitDir = join(writerRepoDir, '.git');
  if (lstatSync(gitDir, { throwIfNoEntry: false }) === undefined) return false;
  assertSafeDirectorySegment(stateReal, gitDir, 'projection writer .git path');
  return true;
}

function normalizeRemoteUrlForWriter(rawUrl: string, relativeBase: string | null): string {
  if (isAbsolute(rawUrl) || rawUrl.startsWith('/') || rawUrl.startsWith('~')) return rawUrl;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) return rawUrl;
  if (/^[A-Za-z]:[/\\]/.test(rawUrl)) return rawUrl;
  if (!rawUrl.startsWith('./') && !rawUrl.startsWith('../')) {
    const colonIndex = rawUrl.indexOf(':');
    const slashIndex = rawUrl.indexOf('/');
    if (colonIndex > 0 && (slashIndex === -1 || colonIndex < slashIndex)) return rawUrl;
  }
  if (relativeBase === null) {
    throw new Error(
      'projection writer cannot resolve a relative remote URL from a linked worktree when the primary checkout cannot be identified; initialize the writer once from the primary checkout or configure an absolute remote URL',
    );
  }
  return resolve(relativeBase, rawUrl);
}

function stringArraysEqual(left: readonly string[] | null, right: readonly string[] | null): boolean {
  if (left === null || right === null) return left === right;
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function splitNonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
}

function tryReadRemoteUrls(repoDir: string, remoteName: string, push: boolean): string[] | null {
  const args = push
    ? ['-C', repoDir, 'remote', 'get-url', '--push', '--all', '--', remoteName]
    : ['-C', repoDir, 'remote', 'get-url', '--all', '--', remoteName];
  const res = gitSpawnSync(args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.status !== 0) return null;
  return splitNonEmptyLines(res.stdout);
}

function readLocalConfigAll(repoDir: string, key: string): string[] {
  const res = gitSpawnSync(['-C', repoDir, 'config', '--local', '--get-all', key], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return res.status === 0 ? splitNonEmptyLines(res.stdout) : [];
}

function tryReadEffectiveSingleConfig(repoDir: string, key: string): string | null {
  const res = gitSpawnSync(['-C', repoDir, 'config', '--includes', '--get', key], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return res.status === 0 ? res.stdout.replace(/\r?\n$/, '') : null;
}

function tryReadEffectiveBooleanConfig(repoDir: string, key: string): string | null {
  const res = gitSpawnSync(['-C', repoDir, 'config', '--includes', '--type=bool', '--get', key], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    throw new Error(`projection writer git config --type=bool --get ${key} failed (${code ?? 'spawn error'})`);
  }
  if (res.status === 0) return res.stdout.replace(/\r?\n$/, '');
  if (res.status === 1) return null;
  throw new Error(`projection writer git config --type=bool --get ${key} failed (exit ${res.status ?? 'signal'})`);
}

function tryReadLocalSingleConfig(repoDir: string, key: string): string | null {
  const res = gitSpawnSync(['-C', repoDir, 'config', '--local', '--get', key], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return res.status === 0 ? res.stdout.replace(/\r?\n$/, '') : null;
}

function runWriterGitConfigOrThrow(writerRepoDir: string, args: readonly string[], operation: string): void {
  const res = gitSpawnSync(['-C', writerRepoDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    throw new Error(`projection writer git ${operation} failed (${code ?? 'spawn error'})`);
  }
  if (res.status !== 0) {
    throw new Error(`projection writer git ${operation} failed (exit ${res.status ?? 'signal'})`);
  }
}

function tryRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

type CredentialVarName = 'helper' | 'usehttppath' | 'username';
const SYNCED_CREDENTIAL_VARS: ReadonlySet<string> = new Set<CredentialVarName>(['helper', 'usehttppath', 'username']);
const HTTP_PATH_VALUED_VARS: ReadonlySet<string> = new Set(['sslcainfo', 'sslcapath', 'sslcert', 'sslkey', 'cookiefile', 'pinnedpubkey']);
const HTTP_RESET_DEFAULTS: Readonly<Record<string, string>> = {
  sslverify: 'true',
  proxy: '',
  sslcainfo: '',
  sslcapath: '',
  sslcert: '',
  sslkey: '',
  cookiefile: '',
  pinnedpubkey: '',
};

interface ConfigEntry {
  readonly key: string;
  readonly value: string;
}

interface ParsedUrlConfigEntry<TVar extends string = string> {
  readonly key: string;
  readonly pattern: string | null;
  readonly varName: TVar;
  readonly value: string;
}

type ParsedCredentialEntry = ParsedUrlConfigEntry<CredentialVarName>;

function splitNamespacedUrlConfigKey(key: string, sectionPrefix: string): { readonly pattern: string | null; readonly varName: string } | null {
  if (!key.startsWith(sectionPrefix)) return null;
  const rest = key.slice(sectionPrefix.length);
  const lastDot = rest.lastIndexOf('.');
  if (lastDot === -1) {
    return rest.length > 0 ? { pattern: null, varName: rest.toLowerCase() } : null;
  }
  if (lastDot === 0) return null;
  const pattern = rest.slice(0, lastDot);
  const varName = rest.slice(lastDot + 1).toLowerCase();
  if (!varName) return null;
  return { pattern, varName };
}

function splitCredentialConfigKey(key: string): { readonly pattern: string | null; readonly varName: CredentialVarName } | null {
  const split = splitNamespacedUrlConfigKey(key, 'credential.');
  if (split === null || !SYNCED_CREDENTIAL_VARS.has(split.varName)) return null;
  return { pattern: split.pattern, varName: split.varName as CredentialVarName };
}

function isConfigEntryArrayPrefix<T extends { readonly key: string; readonly value: string }>(
  prefix: readonly T[],
  full: readonly T[],
): boolean {
  return prefix.length <= full.length && prefix.every((entry, index) => entry.key === full[index]!.key && entry.value === full[index]!.value);
}

function parseNullConfigEntry(record: string, defaultValuelessToTrue = false): ConfigEntry | null {
  const nl = record.indexOf('\n');
  if (nl === -1) {
    if (!record) return null;
    if (defaultValuelessToTrue || record.toLowerCase().endsWith('.usehttppath')) {
      return { key: record, value: 'true' };
    }
    return null;
  }
  if (nl === 0) return null;
  return { key: record.slice(0, nl), value: record.slice(nl + 1) };
}

function readEffectiveUrlConfigEntries<TVar extends string>(
  repoDir: string,
  regex: string,
  sectionLabel: string,
  defaultValuelessToTrue: boolean,
  splitKey: (key: string) => { readonly pattern: string | null; readonly varName: TVar } | null,
): ParsedUrlConfigEntry<TVar>[] {
  const res = gitSpawnSync(['-C', repoDir, 'config', '--show-scope', '--includes', '--null', '--get-regexp', regex], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    throw new Error(`projection writer git config --show-scope --get-regexp ${sectionLabel} failed (${code ?? 'spawn error'})`);
  }
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(`projection writer git config --show-scope --get-regexp ${sectionLabel} failed (exit ${res.status ?? 'signal'})`);
  }
  const entries: ParsedUrlConfigEntry<TVar>[] = [];
  if (res.status === 1 || !res.stdout) return entries;
  const tokens = res.stdout.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i]!;
    if (scope === 'command') continue;
    const parsed = parseNullConfigEntry(tokens[i + 1]!, defaultValuelessToTrue);
    if (parsed === null) continue;
    const split = splitKey(parsed.key);
    if (split === null) continue;
    entries.push({ key: parsed.key, pattern: split.pattern, varName: split.varName, value: parsed.value });
  }
  return entries;
}

function readEffectiveCredentialEntries(repoDir: string): ParsedCredentialEntry[] {
  return readEffectiveUrlConfigEntries(repoDir, '^credential\\.', 'credential', false, splitCredentialConfigKey);
}

function readWriterNonLocalHttpEntries(writerRepoDir: string): ParsedUrlConfigEntry[] {
  const res = gitSpawnSync(
    ['-C', writerRepoDir, 'config', '--show-scope', '--includes', '--null', '--get-regexp', '^http\\.'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    throw new Error(`projection writer git config --show-scope --get-regexp http failed (${code ?? 'spawn error'})`);
  }
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(`projection writer git config --show-scope --get-regexp http failed (exit ${res.status ?? 'signal'})`);
  }
  const entries: ParsedUrlConfigEntry[] = [];
  if (res.status === 1 || !res.stdout) return entries;
  const tokens = res.stdout.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i]!;
    if (scope === 'command' || scope === 'local' || scope === 'worktree') continue;
    const parsed = parseNullConfigEntry(tokens[i + 1]!, true);
    if (parsed === null) continue;
    const split = splitNamespacedUrlConfigKey(parsed.key, 'http.');
    if (split === null) continue;
    entries.push({ key: parsed.key, pattern: split.pattern, varName: split.varName, value: parsed.value });
  }
  return entries;
}

function readWriterCredentialConfigScopes(writerRepoDir: string): {
  readonly directLocalKeys: ReadonlySet<string>;
  readonly nonLocalEntries: readonly ParsedCredentialEntry[];
} {
  const res = gitSpawnSync(
    ['-C', writerRepoDir, 'config', '--show-scope', '--show-origin', '--includes', '--null', '--get-regexp', '^credential\\.'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const directLocalKeys = new Set<string>();
  const nonLocalEntries: ParsedCredentialEntry[] = [];
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    throw new Error(`projection writer git config --show-scope --show-origin credential failed (${code ?? 'spawn error'})`);
  }
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(`projection writer git config --show-scope --show-origin credential failed (exit ${res.status ?? 'signal'})`);
  }
  if (res.status === 1 || !res.stdout) {
    return { directLocalKeys, nonLocalEntries };
  }
  const writerGitConfigReal = tryRealpath(join(writerRepoDir, '.git', 'config'));
  const writerIncludeReal = tryRealpath(join(writerRepoDir, '.git', WRITER_CREDENTIAL_INCLUDE_FILE));
  const tokens = res.stdout.split('\0');
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const scope = tokens[i]!;
    if (scope === 'command') continue;
    const origin = tokens[i + 1]!;
    const parsed = parseNullConfigEntry(tokens[i + 2]!);
    if (parsed === null) continue;
    const originReal = origin.startsWith('file:') ? tryRealpath(resolve(writerRepoDir, origin.slice(5))) : null;
    if (scope === 'local' || scope === 'worktree') {
      if (originReal !== null && writerGitConfigReal !== null && originReal === writerGitConfigReal) {
        directLocalKeys.add(parsed.key);
      } else if (originReal !== null && writerIncludeReal !== null && originReal === writerIncludeReal) {
        continue;
      }
      continue;
    }
    const split = splitCredentialConfigKey(parsed.key);
    if (split === null) continue;
    nonLocalEntries.push({ key: parsed.key, pattern: split.pattern, varName: split.varName, value: parsed.value });
  }
  return { directLocalKeys, nonLocalEntries };
}

function stripHttpUrlCredentials(rawUrl: string): URL | null {
  if (!/^https?:\/\//i.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    return parsed;
  } catch {
    return null;
  }
}

function credentialPatternMatchesUrl(pattern: string, pubUrl: URL): boolean {
  if (/^https?:\/\/$/i.test(pattern)) {
    return pattern.slice(0, -2).toLowerCase() === pubUrl.protocol.toLowerCase();
  }
  let patUrl: URL;
  try {
    patUrl = new URL(pattern.includes('://') ? pattern : `https://${pattern}`);
  } catch {
    return false;
  }
  if (pattern.includes('://') && patUrl.protocol.toLowerCase() !== pubUrl.protocol.toLowerCase()) {
    return false;
  }
  if (patUrl.port !== '' && patUrl.port !== pubUrl.port) {
    return false;
  }
  const patHost = patUrl.hostname.toLowerCase();
  const pubHost = pubUrl.hostname.toLowerCase();
  if (patHost.startsWith('*.')) {
    const suffix = patHost.slice(2);
    if (!suffix || (pubHost !== suffix && !pubHost.endsWith(`.${suffix}`))) return false;
  } else if (patHost !== pubHost) {
    return false;
  }
  const patPath = patUrl.pathname.replace(/\/+$/, '');
  if (patPath === '') return true;
  const pubPath = pubUrl.pathname.replace(/\/+$/, '');
  return pubPath === patPath || pubPath.startsWith(`${patPath}/`);
}

function isRelevantCredentialConfigKey(key: string, httpUrls: readonly URL[]): boolean {
  const split = splitCredentialConfigKey(key);
  if (split === null) return false;
  if (split.pattern === null) return true;
  return httpUrls.some(url => credentialPatternMatchesUrl(split.pattern!, url));
}

function isRelevantHttpConfigKey(key: string, httpUrls: readonly URL[]): boolean {
  const split = splitNamespacedUrlConfigKey(key, 'http.');
  if (split === null) return false;
  if (split.pattern === null) return true;
  return httpUrls.some(url => credentialPatternMatchesUrl(split.pattern!, url));
}

function resolveHttpConfigValue(sourceRepoDir: string, varName: string, value: string): string {
  if (!HTTP_PATH_VALUED_VARS.has(varName)) return value;
  if (!value || value.startsWith('~') || isAbsolute(value) || /^[A-Za-z]:[/\\]/.test(value)) {
    return value;
  }
  if (varName === 'pinnedpubkey' && /^sha256\/\//i.test(value)) {
    return value;
  }
  return resolve(sourceRepoDir, value);
}

/**
 * Forward relevant effective `http.*` Git transport settings (TLS CA/client certs, proxy, extra
 * headers) into `GIT_CONFIG_COUNT` ahead of caller overrides without persisting secrets or `http.*`
 * files under `ARCHCONTEXT_STATE_DIR`.
 */
export function buildWriterGitTransportEnv(
  sourceRepoDir: string,
  writerRepoDir: string,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const fetchUrls = tryReadRemoteUrls(sourceRepoDir, WRITER_DEFAULT_REMOTE, false) ?? [];
  const pushUrls = tryReadRemoteUrls(sourceRepoDir, WRITER_DEFAULT_REMOTE, true) ?? [];
  const httpUrls = [...fetchUrls, ...pushUrls]
    .map(stripHttpUrlCredentials)
    .filter((url): url is URL => url !== null);
  if (httpUrls.length === 0) return baseEnv;

  const sourceEntries = readEffectiveUrlConfigEntries(
    sourceRepoDir,
    '^http\\.',
    'http',
    true,
    (key) => splitNamespacedUrlConfigKey(key, 'http.'),
  )
    .filter(entry => isRelevantHttpConfigKey(entry.key, httpUrls))
    .map(entry => ({ ...entry, value: resolveHttpConfigValue(sourceRepoDir, entry.varName, entry.value) }));
  const nonLocalEntries = readWriterNonLocalHttpEntries(writerRepoDir)
    .filter(entry => isRelevantHttpConfigKey(entry.key, httpUrls));

  const varNames = [...new Set([...sourceEntries.map(entry => entry.varName), ...nonLocalEntries.map(entry => entry.varName)])];
  const delta: ParsedUrlConfigEntry[] = [];
  for (const varName of varNames) {
    const sourceVar = sourceEntries.filter(entry => entry.varName === varName);
    const nonLocalVar = nonLocalEntries.filter(entry => entry.varName === varName);
    if (isConfigEntryArrayPrefix(nonLocalVar, sourceVar)) {
      delta.push(...sourceVar.slice(nonLocalVar.length));
    } else if (varName === 'extraheader') {
      if (nonLocalVar.length > 0 && sourceVar[0]?.value !== '') {
        delta.push({ key: 'http.extraheader', pattern: null, varName: 'extraheader', value: '' });
      }
      delta.push(...sourceVar);
    } else if (nonLocalVar.length > 0 && sourceVar.length === 0) {
      if (Object.prototype.hasOwnProperty.call(HTTP_RESET_DEFAULTS, varName)) {
        delta.push({ key: `http.${varName}`, pattern: null, varName, value: HTTP_RESET_DEFAULTS[varName]! });
      }
    } else {
      delta.push(...sourceVar);
    }
  }

  if (delta.length === 0) return baseEnv;

  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const existingPairs: { readonly key: string; readonly value: string }[] = [];
  const rawCount = baseEnv.GIT_CONFIG_COUNT?.trim();
  const existingCount = rawCount && /^\d+$/.test(rawCount) ? Number.parseInt(rawCount, 10) : 0;
  for (let i = 0; i < existingCount; i += 1) {
    const key = baseEnv[`GIT_CONFIG_KEY_${i}`];
    const value = baseEnv[`GIT_CONFIG_VALUE_${i}`];
    if (typeof key === 'string' && typeof value === 'string') {
      existingPairs.push({ key, value });
    }
  }
  for (const envKey of Object.keys(nextEnv)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(envKey)) {
      delete nextEnv[envKey];
    }
  }
  const combined = [...delta.map(entry => ({ key: entry.key, value: entry.value })), ...existingPairs];
  nextEnv.GIT_CONFIG_COUNT = String(combined.length);
  combined.forEach((pair, index) => {
    nextEnv[`GIT_CONFIG_KEY_${index}`] = pair.key;
    nextEnv[`GIT_CONFIG_VALUE_${index}`] = pair.value;
  });
  return nextEnv;
}

function syncMultiValuedLocalConfig(
  writerRepoDir: string,
  key: string,
  currentValues: readonly string[],
  desiredValues: readonly string[],
  operationLabel: string,
): void {
  if (stringArraysEqual(currentValues, desiredValues)) return;
  if (desiredValues.length === 0) {
    if (currentValues.length > 0) {
      runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--unset-all', key], `config --unset-all ${operationLabel}`);
    }
    return;
  }
  runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--replace-all', key, desiredValues[0]!], `config --replace-all ${operationLabel}`);
  for (const extra of desiredValues.slice(1)) {
    runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--add', key, extra], `config --add ${operationLabel}`);
  }
}

function isProvenPrimaryWorktree(candidate: string, commonDir: string): boolean {
  if (!candidate || !existsSync(candidate)) return false;
  const canonical = tryRealpath(candidate);
  if (canonical === null || canonical === commonDir) return false;
  if (tryResolveGitDir(canonical) !== commonDir || tryResolveGitCommonDir(canonical) !== commonDir) {
    return false;
  }
  const trackedRes = gitSpawnSync(['-C', canonical, 'ls-files', '-z'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (trackedRes.status !== 0 || !trackedRes.stdout) return false;
  return trackedRes.stdout
    .split('\0')
    .some(relPath => relPath.length > 0 && existsSync(join(canonical, relPath)));
}

function resolvePrimaryWorktreeFromGitList(sourceRepoDir: string, commonDir: string): string | null {
  const res = gitSpawnSync(['-C', sourceRepoDir, 'worktree', 'list', '--porcelain', '-z'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0 || !res.stdout) return null;
  for (const token of res.stdout.split('\0')) {
    if (token === '') break;
    if (!token.startsWith('worktree ')) continue;
    const candidate = token.slice('worktree '.length);
    if (!isProvenPrimaryWorktree(candidate, commonDir)) return null;
    return tryRealpath(candidate);
  }
  return null;
}

function resolveRelativeRemoteBase(sourceRepoDir: string, commonDir: string, writerRepoDir?: string): string | null {
  const gitDir = tryResolveGitDir(sourceRepoDir);
  if (gitDir !== null && gitDir === commonDir) {
    const topLevelRes = gitSpawnSync(['-C', sourceRepoDir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (topLevelRes.status === 0) {
      const topLevel = topLevelRes.stdout.trim();
      if (topLevel.length > 0) {
        const canonicalTopLevel = realpathSync(topLevel);
        if (writerRepoDir !== undefined && tryReadLocalSingleConfig(writerRepoDir, WRITER_RELATIVE_REMOTE_BASE_CONFIG_KEY) !== canonicalTopLevel) {
          runWriterGitConfigOrThrow(
            writerRepoDir,
            ['config', '--local', '--replace-all', WRITER_RELATIVE_REMOTE_BASE_CONFIG_KEY, canonicalTopLevel],
            `config --replace-all ${WRITER_RELATIVE_REMOTE_BASE_CONFIG_KEY}`,
          );
        }
        return canonicalTopLevel;
      }
    }
    return commonDir;
  }

  const coreWorktree = tryReadEffectiveSingleConfig(sourceRepoDir, 'core.worktree');
  if (coreWorktree !== null && coreWorktree.length > 0) {
    const resolvedWorktree = resolve(commonDir, coreWorktree);
    if (existsSync(resolvedWorktree)) return realpathSync(resolvedWorktree);
  }

  if (writerRepoDir !== undefined) {
    const persistedBase = tryReadLocalSingleConfig(writerRepoDir, WRITER_RELATIVE_REMOTE_BASE_CONFIG_KEY);
    if (persistedBase !== null && persistedBase.length > 0 && existsSync(persistedBase)) {
      const canonicalPersistedBase = realpathSync(persistedBase);
      if (tryResolveGitCommonDir(canonicalPersistedBase) === commonDir) {
        return canonicalPersistedBase;
      }
    }
  }

  const primaryFromList = resolvePrimaryWorktreeFromGitList(sourceRepoDir, commonDir);
  if (primaryFromList !== null) return primaryFromList;

  return null;
}

function computeCredentialVarDelta(
  varName: CredentialVarName,
  nonLocal: readonly ParsedCredentialEntry[],
  source: readonly ParsedCredentialEntry[],
): readonly ParsedCredentialEntry[] {
  if (isConfigEntryArrayPrefix(nonLocal, source)) {
    return source.slice(nonLocal.length);
  }
  if (nonLocal.length === 0) {
    return source;
  }
  if (varName === 'helper') {
    return source[0]?.value === ''
      ? source
      : [{ key: 'credential.helper', pattern: null, varName: 'helper', value: '' }, ...source];
  }
  if (varName === 'usehttppath') {
    return source.length > 0 && source[0]!.pattern === null
      ? source
      : [{ key: 'credential.usehttppath', pattern: null, varName: 'usehttppath', value: 'false' }, ...source];
  }
  return source.length > 0 && source[0]!.pattern === null
    ? source
    : [{ key: 'credential.username', pattern: null, varName: 'username', value: '' }, ...source];
}

function escapeGitConfigSectionPattern(pattern: string): string {
  if (/[\r\n\0]/.test(pattern)) {
    throw new Error('projection writer credential config section pattern contains unsupported control characters');
  }
  return pattern.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeGitConfigValue(value: string): string {
  if (/[\r\0]/.test(value)) {
    throw new Error('projection writer credential config value contains unsupported control characters');
  }
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\x08/g, '\\b');
}

function formatWriterCredentialIncludeFile(entries: readonly ParsedCredentialEntry[]): string {
  const lines: string[] = [];
  let currentPattern: string | null | undefined;
  for (const entry of entries) {
    if (entry.pattern !== currentPattern) {
      currentPattern = entry.pattern;
      lines.push(
        currentPattern === null
          ? '[credential]'
          : `[credential "${escapeGitConfigSectionPattern(currentPattern)}"]`,
      );
    }
    lines.push(`\t${entry.varName} = "${escapeGitConfigValue(entry.value)}"`);
  }
  return `${lines.join('\n')}\n`;
}

function syncCredentialConfigs(
  sourceRepoDir: string,
  writerRepoDir: string,
  publicationUrls: readonly string[],
): void {
  const httpUrls = publicationUrls
    .map(stripHttpUrlCredentials)
    .filter((url): url is URL => url !== null);
  const { directLocalKeys, nonLocalEntries } = readWriterCredentialConfigScopes(writerRepoDir);
  const sourceEntries = httpUrls.length > 0
    ? readEffectiveCredentialEntries(sourceRepoDir).filter(entry => isRelevantCredentialConfigKey(entry.key, httpUrls))
    : [];
  const relevantNonLocal = httpUrls.length > 0
    ? nonLocalEntries.filter(entry => isRelevantCredentialConfigKey(entry.key, httpUrls))
    : [];

  const byVar = (list: readonly ParsedCredentialEntry[], varName: CredentialVarName) =>
    list.filter(entry => entry.varName === varName);
  const desiredEntries: readonly ParsedCredentialEntry[] = httpUrls.length === 0
    ? []
    : [
        ...computeCredentialVarDelta('helper', byVar(relevantNonLocal, 'helper'), byVar(sourceEntries, 'helper')),
        ...computeCredentialVarDelta('usehttppath', byVar(relevantNonLocal, 'usehttppath'), byVar(sourceEntries, 'usehttppath')),
        ...computeCredentialVarDelta('username', byVar(relevantNonLocal, 'username'), byVar(sourceEntries, 'username')),
      ];

  for (const legacyKey of directLocalKeys) {
    runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--unset-all', legacyKey], 'config --unset-all credential');
  }

  const includeFilePath = join(writerRepoDir, '.git', WRITER_CREDENTIAL_INCLUDE_FILE);
  const includeStat = lstatSync(includeFilePath, { throwIfNoEntry: false });
  if (includeStat && (includeStat.isSymbolicLink() || includeStat.isDirectory())) {
    throw new Error('projection writer credential include path must be a regular file');
  }

  const includePattern = '^repo-harness-credential\\.gitconfig$';
  const currentIncludes = readLocalConfigAll(writerRepoDir, 'include.path');
  const includeCount = currentIncludes.filter(value => value === WRITER_CREDENTIAL_INCLUDE_FILE).length;

  if (desiredEntries.length === 0) {
    if (includeCount > 0) {
      runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--unset-all', 'include.path', includePattern], 'config --unset-all include.path');
    }
    rmSync(includeFilePath, { force: true });
    return;
  }

  const formatted = formatWriterCredentialIncludeFile(desiredEntries);
  const existing = includeStat ? readFileSync(includeFilePath, 'utf8') : null;
  if (existing !== formatted) {
    writeFileSync(includeFilePath, formatted, { encoding: 'utf8', mode: 0o600 });
  }

  if (includeCount !== 1 || currentIncludes[currentIncludes.length - 1] !== WRITER_CREDENTIAL_INCLUDE_FILE) {
    if (includeCount > 0) {
      runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--unset-all', 'include.path', includePattern], 'config --unset-all include.path');
    }
    runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--add', 'include.path', WRITER_CREDENTIAL_INCLUDE_FILE], 'config --add include.path');
  }
}

function syncWriterGitConfig(sourceRepoDir: string, commonDir: string, writerRepoDir: string): void {
  const relativeBase = resolveRelativeRemoteBase(sourceRepoDir, commonDir, writerRepoDir);
  const sourceFetch = tryReadRemoteUrls(sourceRepoDir, WRITER_DEFAULT_REMOTE, false);
  const writerFetch = tryReadRemoteUrls(writerRepoDir, WRITER_DEFAULT_REMOTE, false);
  let publicationUrls: string[] = [];

  if (sourceFetch === null || sourceFetch.length === 0) {
    if (writerFetch !== null) {
      runWriterGitConfigOrThrow(writerRepoDir, ['remote', 'remove', WRITER_DEFAULT_REMOTE], `remote remove ${WRITER_DEFAULT_REMOTE}`);
    }
  } else {
    const desiredFetch = sourceFetch.map(url => normalizeRemoteUrlForWriter(url, relativeBase));
    if (!stringArraysEqual(writerFetch, desiredFetch)) {
      if (writerFetch === null) {
        runWriterGitConfigOrThrow(writerRepoDir, ['remote', 'add', WRITER_DEFAULT_REMOTE, desiredFetch[0]!], `remote add ${WRITER_DEFAULT_REMOTE}`);
        for (const extra of desiredFetch.slice(1)) {
          runWriterGitConfigOrThrow(writerRepoDir, ['remote', 'set-url', '--add', WRITER_DEFAULT_REMOTE, extra], `remote set-url --add ${WRITER_DEFAULT_REMOTE}`);
        }
      } else {
        syncMultiValuedLocalConfig(writerRepoDir, `remote.${WRITER_DEFAULT_REMOTE}.url`, writerFetch, desiredFetch, `remote.${WRITER_DEFAULT_REMOTE}.url`);
      }
    }
    const sourcePush = tryReadRemoteUrls(sourceRepoDir, WRITER_DEFAULT_REMOTE, true) ?? sourceFetch;
    const desiredPush = sourcePush.map(url => normalizeRemoteUrlForWriter(url, relativeBase));
    const writerPush = readLocalConfigAll(writerRepoDir, `remote.${WRITER_DEFAULT_REMOTE}.pushurl`);
    syncMultiValuedLocalConfig(writerRepoDir, `remote.${WRITER_DEFAULT_REMOTE}.pushurl`, writerPush, desiredPush, `remote.${WRITER_DEFAULT_REMOTE}.pushurl`);
    publicationUrls = [...desiredFetch, ...desiredPush];
  }

  for (const key of SYNCED_LOCAL_GIT_CONFIG_KEYS) {
    const sourceValue = key === 'commit.gpgsign'
      ? tryReadEffectiveBooleanConfig(sourceRepoDir, key)
      : tryReadEffectiveSingleConfig(sourceRepoDir, key);
    const writerValue = tryReadLocalSingleConfig(writerRepoDir, key);
    if (sourceValue === writerValue) continue;
    if (sourceValue === null) {
      runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--unset-all', key], `config --unset-all ${key}`);
    } else {
      runWriterGitConfigOrThrow(writerRepoDir, ['config', '--local', '--replace-all', key, sourceValue], `config --replace-all ${key}`);
    }
  }

  syncCredentialConfigs(sourceRepoDir, writerRepoDir, publicationUrls);
}

type NormalizedRemoteTarget =
  | { readonly kind: 'github'; readonly canonical: string; readonly display: string }
  | { readonly kind: 'local'; readonly canonical: string; readonly display: string };

const SCP_REMOTE_PATTERN = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([^/\s?#][^?\s#]*)$/;
const DEFAULT_SCHEME_PORTS: Readonly<Record<string, string>> = {
  'https:': '443',
  'http:': '80',
  'ssh:': '22',
  'git+ssh:': '22',
  'git:': '9418',
};

function canonicalizeGithubRepoPath(host: string, rawPath: string, port = ''): NormalizedRemoteTarget | null {
  const trimmedPath = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const segments = trimmedPath.split('/').filter(Boolean);
  if (segments.length !== 2) return null;
  const hostWithPort = port ? `${host.toLowerCase()}:${port}` : host.toLowerCase();
  const normalized = `${hostWithPort}/${segments[0]!.toLowerCase()}/${segments[1]!.toLowerCase()}`;
  return { kind: 'github', canonical: normalized, display: normalized };
}

function normalizeRemoteTarget(rawUrl: string, relativeBase: string | null): NormalizedRemoteTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(?:https?|ssh|git\+ssh|git):\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (!parsed.hostname) return null;
    const defaultPort = DEFAULT_SCHEME_PORTS[parsed.protocol.toLowerCase()];
    const port = parsed.port && parsed.port !== defaultPort ? parsed.port : '';
    return canonicalizeGithubRepoPath(parsed.hostname, parsed.pathname, port);
  }
  if (/^file:\/\//i.test(trimmed)) {
    let localPath: string;
    try {
      localPath = fileURLToPath(new URL(trimmed));
    } catch {
      return null;
    }
    const canonical = tryRealpath(localPath);
    return canonical === null ? null : { kind: 'local', canonical, display: canonical };
  }
  if (!trimmed.startsWith('./') && !trimmed.startsWith('../') && !trimmed.startsWith('/') && !/^[A-Za-z]:[/\\]/.test(trimmed)) {
    const scpMatch = SCP_REMOTE_PATTERN.exec(trimmed);
    if (scpMatch) {
      return canonicalizeGithubRepoPath(scpMatch[1]!, scpMatch[2]!);
    }
    if (trimmed.includes(':')) return null;
  }
  const targetPath = isAbsolute(trimmed)
    ? trimmed
    : relativeBase === null
      ? null
      : resolve(relativeBase, trimmed);
  if (targetPath === null) return null;
  const canonical = tryRealpath(targetPath);
  return canonical === null ? null : { kind: 'local', canonical, display: canonical };
}

/**
 * Verify that `origin`'s push target (`git remote get-url --push --all origin` in `writerRepoDir`,
 * or in the provisioned isolated writer repository when `stateDir` is set) identifies the same
 * repository as `releaseRemoteName` in `releaseRepoDir` before invoking `archctx` release
 * publication, failing closed without exposing embedded URL userinfo or credentials.
 */
export function assertReleaseProjectionTargetMatches(
  releaseRepoDir: string,
  releaseRemoteName: string,
  writerRepoDir: string = releaseRepoDir,
  stateDir?: string,
): void {
  const canonicalReleaseRepo = realpathSync(releaseRepoDir);
  const releaseCommonDir = tryResolveGitCommonDir(canonicalReleaseRepo);
  const releaseRelativeBase = releaseCommonDir === null
    ? canonicalReleaseRepo
    : resolveRelativeRemoteBase(canonicalReleaseRepo, releaseCommonDir);
  const releaseUrls = tryReadRemoteUrls(canonicalReleaseRepo, releaseRemoteName, false);
  if (releaseUrls === null || releaseUrls.length === 0) {
    throw new Error(`release remote ${releaseRemoteName} has no fetch URL configured`);
  }
  const releaseTarget = normalizeRemoteTarget(releaseUrls[0]!, releaseRelativeBase);
  if (releaseTarget === null) {
    throw new Error(`release remote ${releaseRemoteName} URL could not be normalized (credentials redacted)`);
  }

  const canonicalWriterRepo = realpathSync(writerRepoDir);
  const effectiveWriterRepo = stateDir && stateDir.length > 0
    ? ensureIsolatedWriterRepository(stateDir, canonicalWriterRepo)
    : canonicalWriterRepo;
  const writerCommonDir = tryResolveGitCommonDir(effectiveWriterRepo);
  let writerRelativeBase = writerCommonDir === null
    ? effectiveWriterRepo
    : resolveRelativeRemoteBase(effectiveWriterRepo, writerCommonDir);
  if (writerRelativeBase === null && releaseCommonDir !== null && writerCommonDir === releaseCommonDir) {
    writerRelativeBase = releaseRelativeBase;
  }
  const writerPushUrls = tryReadRemoteUrls(effectiveWriterRepo, WRITER_DEFAULT_REMOTE, true);
  if (writerPushUrls === null || writerPushUrls.length === 0) {
    throw new Error(`projection writer remote ${WRITER_DEFAULT_REMOTE} has no push URL configured`);
  }
  for (const rawPushUrl of writerPushUrls) {
    const pushTarget = normalizeRemoteTarget(rawPushUrl, writerRelativeBase);
    if (pushTarget === null) {
      throw new Error(`projection writer ${WRITER_DEFAULT_REMOTE} push URL could not be normalized (credentials redacted)`);
    }
    if (pushTarget.kind !== releaseTarget.kind || pushTarget.canonical !== releaseTarget.canonical) {
      throw new Error(
        `projection writer ${WRITER_DEFAULT_REMOTE} push target (${pushTarget.display}) does not match release remote ${releaseRemoteName} (${releaseTarget.display})`,
      );
    }
  }
}

/**
 * Provision an isolated bare-skeleton Git repository under `stateDir` for `archctx` writer runs so
 * upstream `git worktree prune` runs inside the isolated repository and never touches user worktrees.
 */
export function ensureIsolatedWriterRepository(stateDir: string, repoRoot: string): string {
  if (!stateDir || !isAbsolute(stateDir)) {
    throw new Error('ARCHCONTEXT_STATE_DIR must be an explicit absolute path for the shared writer state');
  }
  const canonicalRepo = realpathSync(repoRoot);
  const commonDir = tryResolveGitCommonDir(canonicalRepo);
  if (commonDir === null) return repoRoot;

  const key = stateScopedKey(commonDir);
  const { stateReal, dir: writerBaseDir } = ensureSafeWriterDirectoryChain(stateDir, ['repo-harness', 'writer-repos', key]);
  const writerRepoDir = join(writerBaseDir, 'repo');

  if (!hasSafeInitializedWriterRepo(stateReal, writerRepoDir)) {
    const tempInitDir = join(writerBaseDir, `repo.init-${process.pid}-${randomBytes(6).toString('hex')}`);
    mkdirSync(tempInitDir, { mode: 0o700 });
    try {
      runWriterGitConfigOrThrow(tempInitDir, ['init', '-q', '-b', WRITER_DEFAULT_BASE], 'init');
      try {
        renameSync(tempInitDir, writerRepoDir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EISDIR') || !hasSafeInitializedWriterRepo(stateReal, writerRepoDir)) {
          throw error;
        }
      }
    } finally {
      rmSync(tempInitDir, { recursive: true, force: true });
    }
    if (!hasSafeInitializedWriterRepo(stateReal, writerRepoDir)) {
      throw new Error(`failed to initialize projection writer repository at ${writerRepoDir}`);
    }
  }

  syncWriterGitConfig(canonicalRepo, commonDir, writerRepoDir);
  return writerRepoDir;
}

export function projectionPublishWindowStatePath(stateDir: string, repoRoot: string): string {
  return join(stateDir, 'repo-harness', 'publish-window', `${stateScopedKey(realpathSync(repoRoot))}.json`);
}

export function projectionVerifiedPublishStatePath(stateDir: string, repoRoot: string): string {
  return join(stateDir, 'repo-harness', 'verified-publish', `${stateScopedKey(resolveRepositoryIdentity(repoRoot))}.json`);
}

function readWriterStateFile<T>(
  path: string,
  label: string,
  fallback: () => T,
  decode: (parsed: unknown) => T,
): T {
  assertSafeWriterStatePath(path, label);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${label} at ${path} is not valid JSON`);
  }
  return decode(parsed);
}

function writeWriterStateFile(path: string, label: string, state: unknown): void {
  assertSafeWriterStatePath(path, label);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  publishFileByRename(path, Buffer.from(`${JSON.stringify(state, null, 2)}\n`, 'utf8'), temporary);
}

export function readProjectionPublishWindowState(path: string): ProjectionPublishWindowStateV1 {
  return readWriterStateFile(
    path,
    'projection publish window state',
    defaultProjectionPublishWindowState,
    decodeProjectionPublishWindowState,
  );
}

function writeProjectionPublishWindowState(path: string, state: ProjectionPublishWindowStateV1): void {
  writeWriterStateFile(path, 'projection publish window state', state);
}

export function readProjectionVerifiedPublishState(path: string): ProjectionVerifiedPublishStateV1 {
  return readWriterStateFile(
    path,
    'projection verified publish state',
    defaultProjectionVerifiedPublishState,
    decodeProjectionVerifiedPublishState,
  );
}

export function writeProjectionVerifiedPublishState(path: string, state: ProjectionVerifiedPublishStateV1): void {
  writeWriterStateFile(path, 'projection verified publish state', state);
}

function isSubpathWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function resolveValidatedWriterWorktree(
  stateDir: string,
  worktreePath: string,
): { readonly stateReal: string; readonly wtReal: string } | null {
  const stateStat = lstatSync(stateDir, { throwIfNoEntry: false });
  if (stateStat === undefined) return null;
  if (stateStat.isSymbolicLink() || !stateStat.isDirectory()) {
    throw new Error(`projection writer state directory is not a regular directory: ${stateDir}`);
  }
  const wtStat = lstatSync(worktreePath, { throwIfNoEntry: false });
  if (wtStat === undefined) return null;
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
    throw new Error(`projection writer worktree path is not a regular directory: ${worktreePath}`);
  }
  const stateReal = realpathSync(stateDir);
  const wtReal = realpathSync(worktreePath);
  if (!isSubpathWithin(stateReal, wtReal)) {
    throw new Error(`projection writer worktree escapes state directory: ${worktreePath}`);
  }
  return { stateReal, wtReal };
}

/**
 * Clear `lastSuccessfulSha` metadata from archctx's `state.json` sibling of `worktreePath` ONLY when
 * that cache recorded an `applied-partial` outcome for `expectedBaseSha`. Keeps `runSequence`,
 * `remote`, `base`, `branch`, `lastProcessedSha`, and `lastRun` intact so a retry re-runs `apply`
 * instead of short-circuiting as `already-processed`.
 */
export function clearPartialProjectionWriterCache(
  stateDir: string,
  worktreePath: string,
  expectedBaseSha: string,
): boolean {
  if (!SHA_HEX_PATTERN.test(expectedBaseSha)) return false;
  const resolved = resolveValidatedWriterWorktree(stateDir, worktreePath);
  if (resolved === null) return false;
  const { stateReal, wtReal } = resolved;
  const parentDir = dirname(wtReal);
  if (parentDir !== stateReal && !isSubpathWithin(stateReal, parentDir)) {
    throw new Error(`projection writer state directory escapes root state directory: ${parentDir}`);
  }
  const statePath = join(parentDir, 'state.json');
  assertSafeWriterStatePath(statePath, 'projection writer state');
  let raw: string;
  try {
    raw = readFileSync(statePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  const state = parsed as Record<string, unknown>;
  if (state.schemaVersion !== 'archcontext.projection-writer-state/v1') return false;
  if (state.lastSuccessfulSha !== expectedBaseSha) return false;
  const lastRun = state.lastRun;
  if (typeof lastRun !== 'object' || lastRun === null || Array.isArray(lastRun)) return false;
  const runRecord = lastRun as Record<string, unknown>;
  if (runRecord.baseSha !== expectedBaseSha || runRecord.projectionStatus !== 'applied-partial') {
    return false;
  }
  const cleared = {
    ...state,
    lastSuccessfulSha: null,
    lastSuccessfulBranch: null,
    lastSuccessfulCommit: null,
    lastSuccessfulPublisher: null,
    lastSuccessfulFiles: [],
  };
  const temporary = `${statePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  publishFileByRename(statePath, Buffer.from(`${JSON.stringify(cleared, null, 2)}\n`, 'utf8'), temporary);
  return true;
}

interface VerifiedPublishEvaluation {
  readonly verified: boolean;
  readonly baseShaMismatch: boolean;
  readonly actualBaseSha: string | null;
  readonly result: 'up-to-date' | 'published' | null;
  readonly baseSha: string | null;
  readonly publishedCommit: string | null;
}

async function verifyPublishOutcome(
  outcome: WriterPublishOutcome,
  preStatusOutcome: WriterPublishOutcome | undefined,
  verifiedState: ProjectionVerifiedPublishStateV1,
  options: {
    readonly expectedBaseSha?: string;
    readonly revalidateCoverage?: ProjectionRevalidator;
  } = {},
): Promise<VerifiedPublishEvaluation> {
  if (typeof outcome === 'number') {
    return { verified: false, baseShaMismatch: false, actualBaseSha: null, result: null, baseSha: null, publishedCommit: null };
  }
  const completion = parseProjectionPublishRunCompletion(outcome.stdout);
  const actualBaseSha = 'baseSha' in completion ? completion.baseSha : extractProjectionPublishBaseSha(outcome.stdout);
  const publishedCommit = 'publishedCommit' in completion ? completion.publishedCommit : null;
  if (outcome.exitCode !== 0) {
    return { verified: false, baseShaMismatch: false, actualBaseSha, result: null, baseSha: null, publishedCommit: null };
  }
  if (options.expectedBaseSha !== undefined && actualBaseSha !== options.expectedBaseSha) {
    return { verified: false, baseShaMismatch: true, actualBaseSha, result: null, baseSha: null, publishedCommit: null };
  }
  if (completion.complete) {
    return {
      verified: true,
      baseShaMismatch: false,
      actualBaseSha: completion.baseSha,
      result: completion.result,
      baseSha: completion.baseSha,
      publishedCommit: completion.publishedCommit,
    };
  }
  if (!completion.needsStatusVerification || completion.baseSha === null) {
    return { verified: false, baseShaMismatch: false, actualBaseSha, result: null, baseSha: null, publishedCommit: null };
  }
  const targetSha = completion.baseSha;
  const preStatusOk = preStatusOutcome !== undefined
    && typeof preStatusOutcome !== 'number'
    && preStatusOutcome.exitCode === 0;
  if (preStatusOk && statusShowsAppliedPartialForBase(preStatusOutcome.stdout, targetSha)) {
    return { verified: false, baseShaMismatch: false, actualBaseSha: targetSha, result: null, baseSha: null, publishedCommit: null };
  }
  const statusVerified = preStatusOk
    && parseProjectionPublishStatusCoverage(preStatusOutcome.stdout, targetSha, publishedCommit).complete;
  const recordVerified = verifiedState.verified_base_sha === targetSha
    && verifiedState.verified_result !== null
    && (
      (completion.result === 'already-processed' && (publishedCommit === null || verifiedState.verified_published_commit === publishedCommit))
      || (completion.result === 'published' && publishedCommit !== null && verifiedState.verified_result === 'published' && verifiedState.verified_published_commit === publishedCommit)
    );
  if (statusVerified || recordVerified) {
    return {
      verified: true,
      baseShaMismatch: false,
      actualBaseSha: targetSha,
      result: completion.result === 'published'
        ? 'published'
        : recordVerified
          ? verifiedState.verified_result
          : 'published',
      baseSha: targetSha,
      publishedCommit: completion.result === 'published'
        ? publishedCommit
        : recordVerified
          ? verifiedState.verified_published_commit
          : publishedCommit,
    };
  }
  if (options.revalidateCoverage) {
    const revalidated = await options.revalidateCoverage({ baseSha: targetSha, publishedCommit });
    if (revalidated) {
      return {
        verified: true,
        baseShaMismatch: false,
        actualBaseSha: targetSha,
        result: 'published',
        baseSha: targetSha,
        publishedCommit,
      };
    }
  }
  return { verified: false, baseShaMismatch: false, actualBaseSha: targetSha, result: null, baseSha: null, publishedCommit: null };
}

function buildRecordedVerifiedState(
  evaluation: VerifiedPublishEvaluation,
  now: Date,
): ProjectionVerifiedPublishStateV1 | null {
  if (!evaluation.verified || evaluation.baseSha === null || evaluation.result === null) return null;
  if (!SHA_HEX_PATTERN.test(evaluation.baseSha)) return null;
  if (evaluation.publishedCommit !== null && !SHA_HEX_PATTERN.test(evaluation.publishedCommit)) return null;
  return {
    protocol: PROJECTION_VERIFIED_STATE_PROTOCOL,
    verified_base_sha: evaluation.baseSha,
    verified_result: evaluation.result,
    verified_published_commit: evaluation.publishedCommit,
    updated_at: now.toISOString(),
  };
}

export interface ReleaseProjectionPublishInspectionInput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly expectedBaseSha: string;
  readonly preStatusExitCode?: number;
  readonly preStatusStdout: string;
  readonly stateDir: string;
  readonly cliRoot: string;
  readonly repoRoot?: string;
}

export interface ReleaseProjectionPublishInspectionResult {
  readonly complete: boolean;
  readonly needsCodegraph: boolean;
  readonly result: string;
  readonly baseSha: string;
  readonly summary: string;
}

function publishOutcomeNeedsCodeGraphRecovery(
  outcome: WriterPublishOutcome,
  stderr = '',
  summary?: ProjectionPublishEnvelopeSummary,
): boolean {
  if (typeof outcome === 'number') return false;
  const envelope = summary ?? summarizeProjectionPublishEnvelope(outcome.stdout);
  if (
    envelope.valid
    && envelope.ok
    && (envelope.result === 'published' || envelope.result === 'up-to-date')
    && envelope.projectionStatus === 'applied-partial'
  ) {
    return true;
  }
  if (envelope.errorCode === 'AC_CODE_FACTS_UNAVAILABLE' || envelope.errorCode === 'AC_CODE_FACTS_NOT_READY') {
    return true;
  }
  if (outcome.exitCode === 0) return false;
  const combined = stderr ? `${outcome.stdout}\n${stderr}` : outcome.stdout;
  return /AC_CODE_FACTS_UNAVAILABLE|AC_CODE_FACTS_NOT_READY|codegraph init/i.test(combined);
}

/**
 * Inspect `rh arch projection publish once --base-sha <sha>` output using the same envelope,
 * pre-status coverage, and verified-publish SSOT logic as `runArchitectureWriter`, recording
 * verified state when the outcome is proven complete for `expectedBaseSha`.
 */
export async function inspectReleaseProjectionPublish(
  input: ReleaseProjectionPublishInspectionInput,
): Promise<ReleaseProjectionPublishInspectionResult> {
  const envelopeSummary = summarizeProjectionPublishEnvelope(input.stdout);
  const needsCodegraph = publishOutcomeNeedsCodeGraphRecovery(
    { exitCode: input.exitCode, stdout: input.stdout },
    input.stderr,
    envelopeSummary,
  );

  const verifiedPath = projectionVerifiedPublishStatePath(input.stateDir, input.repoRoot ?? input.cliRoot);
  let stateError = '';
  let verifiedState = defaultProjectionVerifiedPublishState();
  try {
    verifiedState = readProjectionVerifiedPublishState(verifiedPath);
  } catch (error) {
    stateError = error instanceof Error ? error.message : String(error);
  }

  const preStatusExitCode = input.preStatusExitCode ?? (input.preStatusStdout.trim().length > 0 ? 0 : 1);
  const evaluation: VerifiedPublishEvaluation = stateError
    ? { verified: false, baseShaMismatch: false, actualBaseSha: envelopeSummary.baseSha, result: null, baseSha: null, publishedCommit: null }
    : await verifyPublishOutcome(
        { exitCode: input.exitCode, stdout: input.stdout },
        { exitCode: preStatusExitCode, stdout: input.preStatusStdout },
        verifiedState,
        { expectedBaseSha: input.expectedBaseSha },
      );

  if (!stateError && input.exitCode === 0 && evaluation.verified) {
    const nextVerifiedState = buildRecordedVerifiedState(evaluation, new Date());
    if (nextVerifiedState) {
      try {
        writeProjectionVerifiedPublishState(verifiedPath, nextVerifiedState);
      } catch (error) {
        stateError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  const complete = !stateError && input.exitCode === 0 && evaluation.verified;
  const actualBaseSha = evaluation.actualBaseSha ?? envelopeSummary.baseSha ?? '';
  const summary = complete
    ? 'ok'
    : stateError
      ? stateError
      : input.exitCode !== 0
        ? `exit ${input.exitCode}${envelopeSummary.errorCode ? ` (${envelopeSummary.errorCode})` : ''}`
        : !envelopeSummary.valid || !envelopeSummary.ok
          ? 'invalid or failed JSON envelope'
          : envelopeSummary.hasError
            ? `error=${envelopeSummary.errorCode ?? 'non-null'}`
            : evaluation.baseShaMismatch
              ? `baseSha mismatch (expected ${input.expectedBaseSha}, got ${actualBaseSha || 'none'})`
              : envelopeSummary.result === 'published' || envelopeSummary.result === 'up-to-date'
                ? `${envelopeSummary.result} with projectionStatus=${envelopeSummary.projectionStatus ?? 'null'}`
                : envelopeSummary.result === 'already-processed'
                  ? `already-processed without verified complete coverage for ${input.expectedBaseSha}`
                  : `result=${envelopeSummary.result || 'unknown'}`;

  return {
    complete,
    needsCodegraph,
    result: envelopeSummary.result,
    baseSha: actualBaseSha,
    summary,
  };
}

export interface RecoverReleaseCodeGraphInput {
  readonly stateDir: string;
  readonly statusStdout: string;
  readonly expectedBaseSha: string;
  readonly consumerRoot: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface RecoverReleaseCodeGraphResult {
  readonly recovered: boolean;
  readonly initializedCodeGraph: boolean;
  readonly clearedPartialCache: boolean;
  readonly worktreePath: string | null;
}

/**
 * Validate the writer worktree reported by `publish status` inside `stateDir`, initialize
 * package-local CodeGraph when `.codegraph/codegraph.db` is missing, and clear any
 * `applied-partial` `lastSuccessfulSha` entry for `expectedBaseSha` so a retry re-runs `apply`.
 */
export function recoverReleaseProjectionCodeGraph(
  input: RecoverReleaseCodeGraphInput,
): RecoverReleaseCodeGraphResult {
  const rawWorktreePath = extractProjectionPublishWorktreePath(input.statusStdout);
  if (rawWorktreePath === null) {
    return { recovered: false, initializedCodeGraph: false, clearedPartialCache: false, worktreePath: null };
  }
  const resolved = resolveValidatedWriterWorktree(input.stateDir, rawWorktreePath);
  if (resolved === null) {
    return { recovered: false, initializedCodeGraph: false, clearedPartialCache: false, worktreePath: null };
  }
  const { wtReal } = resolved;

  assertSafeCodeGraphDestination(wtReal, { env: input.env, pinDefaultDir: true });
  let initializedCodeGraph = false;
  if (lstatSync(join(wtReal, '.codegraph', 'codegraph.db'), { throwIfNoEntry: false }) === undefined) {
    indexPackageLocalCodeGraph(wtReal, {
      consumerRoot: input.consumerRoot,
      policy: readArchitectureProjectionPolicy({ architecture: DEFAULT_GLOBAL_ARCHITECTURE }),
      env: input.env,
    });
    initializedCodeGraph = true;
  }
  const clearedPartialCache = clearPartialProjectionWriterCache(input.stateDir, wtReal, input.expectedBaseSha);
  return {
    recovered: initializedCodeGraph || clearedPartialCache,
    initializedCodeGraph,
    clearedPartialCache,
    worktreePath: wtReal,
  };
}

function writerProjectionPolicy(): ArchitectureProjectionPolicy {
  return {
    provider: 'archctx',
    applyMode: 'manual',
    requiredVersion: ARCHCTX_REQUIRED_VERSION,
    timeoutMs: 120_000,
  };
}

function isSafeCodeGraphSource(root: string, env: NodeJS.ProcessEnv): boolean {
  const indexDirectory = join(root, '.codegraph');
  if (
    lstatSync(indexDirectory, { throwIfNoEntry: false })?.isDirectory() !== true
    || lstatSync(join(indexDirectory, 'codegraph.db'), { throwIfNoEntry: false })?.isFile() !== true
  ) {
    return false;
  }
  try {
    assertSafeCodeGraphDestination(root, { env });
    return true;
  } catch {
    return false;
  }
}

function seedTempCheckWorktreeCodeGraph(
  repoRoot: string,
  checkRoot: string,
  env: NodeJS.ProcessEnv,
  policy: ArchitectureProjectionPolicy,
): void {
  const statusRepoRoot = env.ARCHCONTEXT_STATE_DIR && isAbsolute(env.ARCHCONTEXT_STATE_DIR)
    ? ensureIsolatedWriterRepository(env.ARCHCONTEXT_STATE_DIR, repoRoot)
    : repoRoot;
  let status: ProjectionPublishStatusV1 | null = null;
  try {
    status = new ArchctxClient(statusRepoRoot, ARCHCTX_REQUIRED_VERSION, { env, policy }).data(
      ['projection', 'publish-status', '--remote', WRITER_DEFAULT_REMOTE, '--base', WRITER_DEFAULT_BASE, '--json'],
      policy.timeoutMs,
    ) as ProjectionPublishStatusV1;
  } catch {
    status = null;
  }
  const sourceRoot = isSafeCodeGraphSource(repoRoot, env)
    ? repoRoot
    : typeof status?.worktreePath === 'string' && isSafeCodeGraphSource(status.worktreePath, env)
      ? status.worktreePath
      : null;
  if (sourceRoot !== null) {
    bootstrapWorktreeCodeGraph(sourceRoot, checkRoot, { env, policy, skipPrimaryRefresh: true });
  }
}

function cleanupTempCheckWorktree(
  repoRoot: string,
  tempWorktree: string | undefined,
  tempParent: string | undefined,
): void {
  const git = (args: string[]) => gitExecFileSync(['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (tempWorktree !== undefined) {
    try { git(['worktree', 'remove', '--force', tempWorktree]); } catch { /* best-effort worktree cleanup */ }
  }
  if (tempParent !== undefined) {
    rmSync(tempParent, { recursive: true, force: true });
  }
}

function ensureLocalCommitForRevalidation(
  repoRoot: string,
  commitSha: string,
  fetchRefspec: string,
  fetchTarget: string,
  transportEnv: NodeJS.ProcessEnv,
): boolean {
  const hasCommit = () => {
    const res = gitSpawnSync(['-C', repoRoot, 'rev-parse', '--verify', `${commitSha}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return res.status === 0;
  };
  if (hasCommit()) return true;
  const fetchRes = gitSpawnSync(
    ['-C', repoRoot, 'fetch', '--no-tags', '--no-write-fetch-head', '--quiet', '--', fetchTarget, fetchRefspec],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...transportEnv, GIT_TERMINAL_PROMPT: '0' } },
  );
  if (fetchRes.status !== 0) return false;
  return hasCommit();
}

/**
 * Revalidate complete projection coverage inside an isolated temporary worktree (never mutating `repoRoot/.codegraph`).
 * When `publishedCommit` is provided, verifies its first parent is `baseSha` and checks the published projection commit;
 * otherwise verifies `baseSha` directly via `archctx projection check`.
 */
export function revalidateProjectionBaseCoverage(
  repoRoot: string,
  target: ProjectionRevalidationTarget,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!SHA_HEX_PATTERN.test(target.baseSha)) return false;
  if (target.publishedCommit !== null && !SHA_HEX_PATTERN.test(target.publishedCommit)) return false;
  const git = (cwd: string, args: string[]) => gitExecFileSync(['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const policy = writerProjectionPolicy();
  let worktreeRepoRoot = repoRoot;
  let tempParent: string | undefined;
  let tempWorktree: string | undefined;
  try {
    worktreeRepoRoot = env.ARCHCONTEXT_STATE_DIR && isAbsolute(env.ARCHCONTEXT_STATE_DIR)
      ? ensureIsolatedWriterRepository(env.ARCHCONTEXT_STATE_DIR, repoRoot)
      : repoRoot;
    const transportEnv = buildWriterGitTransportEnv(repoRoot, worktreeRepoRoot, env);
    const fetchTarget = tryReadRemoteUrls(worktreeRepoRoot, WRITER_DEFAULT_REMOTE, true)?.[0] ?? WRITER_DEFAULT_REMOTE;

    let checkoutSha = target.baseSha;
    if (target.publishedCommit !== null) {
      if (!ensureLocalCommitForRevalidation(worktreeRepoRoot, target.publishedCommit, `refs/heads/${PROJECTION_WRITER_DEFAULT_BRANCH}`, fetchTarget, transportEnv)) {
        return false;
      }
      const parent1 = git(worktreeRepoRoot, ['rev-parse', '--verify', `${target.publishedCommit}^1`]);
      if (parent1 !== target.baseSha) return false;
      checkoutSha = target.publishedCommit;
    } else if (!ensureLocalCommitForRevalidation(worktreeRepoRoot, target.baseSha, WRITER_DEFAULT_BASE, fetchTarget, transportEnv)) {
      return false;
    }

    tempParent = mkdtempSync(join(tmpdir(), 'rh-writer-revalidate-'));
    tempWorktree = join(tempParent, 'wt');
    git(worktreeRepoRoot, ['worktree', 'add', '--detach', '--quiet', tempWorktree, checkoutSha]);

    if (!existsSync(join(tempWorktree, PROJECTION_MANIFEST_PATH)) || !existsSync(join(tempWorktree, ARCHCONTEXT_MANIFEST_PATH))) {
      return false;
    }
    seedTempCheckWorktreeCodeGraph(repoRoot, tempWorktree, env, policy);

    const summary = summarizeArchitectureRender(
      runArchitectureProjection(
        architectureProjectionRequest('check', tempWorktree, {
          policy,
          targets: ['agent-context', 'architecture-docs', 'architecture-history'],
        }),
        tempWorktree,
        { env, policy },
      ),
    );
    return summary.renderEquivalent === true && summary.humanActions.length === 0;
  } catch {
    return false;
  } finally {
    cleanupTempCheckWorktree(worktreeRepoRoot, tempWorktree, tempParent);
  }
}

export function resolveFreshnessPushUrls(pushUrls: readonly string[] | null, relativeBase: string | null): readonly string[] {
  if (pushUrls === null || pushUrls.length === 0) {
    throw new Error(`freshness gate requires a push URL for ${WRITER_DEFAULT_REMOTE}`);
  }
  const normalized = pushUrls.map(url => normalizeRemoteUrlForWriter(url, relativeBase));
  if (normalized.length === 1) {
    return [normalized[0]!];
  }
  const targets = normalized.map(url => normalizeRemoteTarget(url, relativeBase));
  const first = targets[0] ?? null;
  if (
    first === null
    || targets.some(target => target === null || target.kind !== first.kind || target.canonical !== first.canonical)
  ) {
    throw new Error(`freshness gate requires all push URLs for ${WRITER_DEFAULT_REMOTE} to identify one repository`);
  }
  const unique: string[] = [];
  for (const url of normalized) {
    if (!unique.includes(url)) unique.push(url);
  }
  return unique;
}

/**
 * Evaluate the architecture freshness gate on the publication target's base branch inside an
 * isolated detached worktree using the same render-check, clock-start, and
 * `classifyArchitectureFreshness` rules as daily CI, keeping `repoRoot` and its
 * `.codegraph/.gitignore` read-only.
 */
export function evaluateRepositoryFreshnessGate(
  repoRoot: string,
  _checkoutRoot: string,
  env: NodeJS.ProcessEnv,
  now: Date,
): FreshnessGateEvaluation {
  const git = (cwd: string, args: string[]) => gitExecFileSync(['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const fetchFromPushUrl = (cwd: string, pushUrl: string, refspec: string, transportEnv: NodeJS.ProcessEnv) => {
    const res = gitSpawnSync(
      ['-C', cwd, 'fetch', '--no-tags', '--no-write-fetch-head', '--quiet', '--', pushUrl, refspec],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...transportEnv, GIT_TERMINAL_PROMPT: '0' } },
    );
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      throw new Error(`freshness gate git fetch failed (${code ?? 'spawn error'})`);
    }
    if (res.status !== 0) {
      throw new Error(`freshness gate git fetch failed (exit ${res.status ?? 'signal'})`);
    }
  };
  const fetchFirstReachablePushUrl = (
    cwd: string,
    pushUrls: readonly string[],
    refspec: string,
    transportEnv: NodeJS.ProcessEnv,
  ): void => {
    let lastError: unknown;
    for (const pushUrl of pushUrls) {
      try {
        fetchFromPushUrl(cwd, pushUrl, refspec, transportEnv);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };
  const policy = writerProjectionPolicy();
  let originMainSha: string | undefined;
  let worktreeRepoRoot: string | undefined;
  let tempParent: string | undefined;
  let tempWorktree: string | undefined;
  try {
    tempParent = mkdtempSync(join(tmpdir(), 'rh-writer-freshness-'));
    tempWorktree = join(tempParent, 'wt');
    const canonicalRepo = realpathSync(repoRoot);
    const commonDir = tryResolveGitCommonDir(canonicalRepo);
    if (env.ARCHCONTEXT_STATE_DIR && isAbsolute(env.ARCHCONTEXT_STATE_DIR)) {
      worktreeRepoRoot = ensureIsolatedWriterRepository(env.ARCHCONTEXT_STATE_DIR, repoRoot);
      const transportEnv = buildWriterGitTransportEnv(repoRoot, worktreeRepoRoot, env);
      const relativeBase = commonDir === null
        ? canonicalRepo
        : resolveRelativeRemoteBase(canonicalRepo, commonDir, worktreeRepoRoot);
      const pushUrls = resolveFreshnessPushUrls(tryReadRemoteUrls(worktreeRepoRoot, WRITER_DEFAULT_REMOTE, true), relativeBase);
      const freshnessRef = 'refs/repo-harness/freshness-base';
      fetchFirstReachablePushUrl(worktreeRepoRoot, pushUrls, `+refs/heads/${WRITER_DEFAULT_BASE}:${freshnessRef}`, transportEnv);
      originMainSha = git(worktreeRepoRoot, ['rev-parse', '--verify', `${freshnessRef}^{commit}`]);
    } else {
      const tempBare = join(tempParent, 'repo.git');
      git(tempParent, ['init', '--bare', '-q', tempBare]);
      worktreeRepoRoot = tempBare;
      const relativeBase = commonDir === null
        ? canonicalRepo
        : resolveRelativeRemoteBase(canonicalRepo, commonDir);
      const pushUrls = resolveFreshnessPushUrls(tryReadRemoteUrls(canonicalRepo, WRITER_DEFAULT_REMOTE, true), relativeBase);
      const transportEnv = buildWriterGitTransportEnv(canonicalRepo, tempBare, env);
      fetchFirstReachablePushUrl(tempBare, pushUrls, `+refs/heads/${WRITER_DEFAULT_BASE}:refs/heads/${WRITER_DEFAULT_BASE}`, transportEnv);
      originMainSha = git(tempBare, ['rev-parse', '--verify', `refs/heads/${WRITER_DEFAULT_BASE}^{commit}`]);
    }

    git(worktreeRepoRoot, ['worktree', 'add', '--detach', '--quiet', tempWorktree, originMainSha]);
    const checkRoot = tempWorktree;

    if (!existsSync(join(checkRoot, PROJECTION_MANIFEST_PATH)) || !existsSync(join(checkRoot, ARCHCONTEXT_MANIFEST_PATH))) {
      return { wouldFail: true, freshness: 'incomplete', reason: 'manifest_missing', baseSha: originMainSha };
    }

    seedTempCheckWorktreeCodeGraph(repoRoot, checkRoot, env, policy);

    const summary = summarizeArchitectureRender(
      runArchitectureProjection(architectureProjectionRequest('check', checkRoot, { policy }), checkRoot, { env, policy }),
    );
    if (summary.renderEquivalent === true) {
      return { wouldFail: false, freshness: 'fresh', baseSha: originMainSha };
    }
    if (summary.renderEquivalent === null) {
      const freshness = classifyArchitectureFreshness(summary, now, now);
      return {
        wouldFail: true,
        freshness,
        reason: summary.humanActions.map(action => action.reasonCode).join(',') || freshness,
        baseSha: originMainSha,
      };
    }

    const manifestCommit = git(checkRoot, ['log', '--first-parent', '-1', '--format=%H', '--', PROJECTION_MANIFEST_PATH]);
    if (!manifestCommit) {
      return { wouldFail: true, freshness: 'incomplete', reason: 'no_manifest_commit', baseSha: originMainSha };
    }
    const afterRaw = git(checkRoot, ['rev-list', '--first-parent', '--reverse', `${manifestCommit}..HEAD`]);
    const after = afterRaw === '' ? [] : afterRaw.split('\n').filter(Boolean);
    const startSha = readRenderClockStart(checkRoot, summary.differingTargets, manifestCommit, after, { env, policy });
    const sinceIso = git(checkRoot, ['show', '-s', '--format=%cI', startSha]);
    const since = new Date(sinceIso);
    if (Number.isNaN(since.getTime())) throw new Error(`invalid commit time ${sinceIso}`);
    const freshness = classifyArchitectureFreshness(summary, since, now);
    return {
      wouldFail: shouldBypassPublishWindowForFreshness(freshness),
      freshness,
      baseSha: originMainSha,
    };
  } catch (error) {
    return {
      wouldFail: true,
      freshness: 'error',
      reason: error instanceof Error ? error.message : String(error),
      ...(originMainSha !== undefined ? { baseSha: originMainSha } : {}),
    };
  } finally {
    cleanupTempCheckWorktree(worktreeRepoRoot ?? repoRoot, tempWorktree, tempParent);
  }
}

/**
 * Each iteration first updates the writer code. An update failure writes a JSON line to stdout
 * every iteration and the same line to stderr once per distinct error, and skips publication:
 * the running code may be older than the archctx that main pins.
 */
function extractMatchingAppliedPartialBaseSha(statusStdout: string, expectedBaseSha?: string): string | null {
  const trimmed = statusStdout.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const envelope = parsed as Record<string, unknown>;
  if (envelope.schemaVersion !== undefined && envelope.schemaVersion !== 'archcontext.envelope/v1') return null;
  if (envelope.ok !== true || envelope.error != null) return null;
  if (typeof envelope.data !== 'object' || envelope.data === null || Array.isArray(envelope.data)) return null;
  const data = envelope.data as Record<string, unknown>;
  if (typeof data.lastRun !== 'object' || data.lastRun === null || Array.isArray(data.lastRun)) return null;
  const lastRun = data.lastRun as Record<string, unknown>;
  if (lastRun.projectionStatus !== 'applied-partial') return null;
  const lastRunBaseSha = typeof lastRun.baseSha === 'string' && SHA_HEX_PATTERN.test(lastRun.baseSha) ? lastRun.baseSha : null;
  const lastSuccessfulSha = typeof data.lastSuccessfulSha === 'string' && SHA_HEX_PATTERN.test(data.lastSuccessfulSha) ? data.lastSuccessfulSha : null;
  if (lastRunBaseSha === null || lastSuccessfulSha !== lastRunBaseSha) return null;
  if (expectedBaseSha !== undefined && lastRunBaseSha !== expectedBaseSha) return null;
  return statusShowsAppliedPartialForBase(statusStdout, lastRunBaseSha) ? lastRunBaseSha : null;
}

async function publishOnceWithCodeGraphRecovery<T extends WriterPublishOutcome>(params: {
  readonly publishOnce: () => Promise<T>;
  readonly readPublishStatus?: () => Promise<WriterPublishOutcome>;
  readonly recoverCodeGraph?: (input: { readonly baseSha: string | null; readonly statusStdout?: string }) => Promise<boolean> | boolean;
  readonly expectedBaseSha?: string;
  readonly onRecoveryError: (error: unknown, baseSha: string | null) => void;
}): Promise<{ readonly outcome: T; readonly preStatusOutcome: WriterPublishOutcome | undefined }> {
  const invokeRecover = async (baseSha: string | null, statusStdout?: string): Promise<boolean> => {
    try {
      return Boolean(await params.recoverCodeGraph!({ baseSha, ...(statusStdout !== undefined ? { statusStdout } : {}) }));
    } catch (error) {
      params.onRecoveryError(error, baseSha);
      return false;
    }
  };

  let preStatusOutcome = params.readPublishStatus ? await params.readPublishStatus() : undefined;
  let recoveryAttempted = false;
  if (
    params.recoverCodeGraph !== undefined
    && preStatusOutcome !== undefined
    && typeof preStatusOutcome !== 'number'
    && preStatusOutcome.exitCode === 0
  ) {
    const partialBaseSha = extractMatchingAppliedPartialBaseSha(preStatusOutcome.stdout, params.expectedBaseSha);
    if (partialBaseSha !== null) {
      recoveryAttempted = true;
      const recoveredBefore = await invokeRecover(partialBaseSha, preStatusOutcome.stdout);
      if (recoveredBefore && params.readPublishStatus) {
        preStatusOutcome = await params.readPublishStatus();
      }
    }
  }

  let outcome = await params.publishOnce();
  if (params.recoverCodeGraph === undefined || recoveryAttempted) {
    return { outcome, preStatusOutcome };
  }
  const envelope = typeof outcome === 'number' ? null : summarizeProjectionPublishEnvelope(outcome.stdout);
  const baseSha = envelope?.baseSha ?? params.expectedBaseSha ?? null;
  const partialReplay = preStatusOutcome !== undefined
    && typeof preStatusOutcome !== 'number'
    && preStatusOutcome.exitCode === 0
    && baseSha !== null
    && statusShowsAppliedPartialForBase(preStatusOutcome.stdout, baseSha)
    && envelope?.result === 'already-processed';
  if (!publishOutcomeNeedsCodeGraphRecovery(outcome, '', envelope ?? undefined) && !partialReplay) {
    return { outcome, preStatusOutcome };
  }
  const recovered = await invokeRecover(baseSha);
  if (recovered) {
    if (params.readPublishStatus) {
      preStatusOutcome = await params.readPublishStatus();
    }
    outcome = await params.publishOnce();
  }
  return { outcome, preStatusOutcome };
}

export async function followArchitectureWriter(checkoutRoot: string, runningHead: string, bun: string, ports: FollowWriterPorts): Promise<number> {
  const windowConfig = ports.windowConfig ?? resolveProjectionPublishWindowConfig();
  const readNow = ports.now ?? (() => new Date());
  const env = ports.env ?? process.env;
  const revalidateCoverage = ports.revalidateCoverage
    ?? ((target: ProjectionRevalidationTarget) => revalidateProjectionBaseCoverage(checkoutRoot, target, env));
  let inMemoryState = ports.windowStatePath ? null : defaultProjectionPublishWindowState();
  let inMemoryVerifiedState = ports.verifiedStatePath ? null : defaultProjectionVerifiedPublishState();
  let noticed: string | null = null;
  for (;;) {
    let sync: WriterCheckoutSync | null = null;
    try {
      sync = syncWriterCheckout(checkoutRoot, runningHead, bun);
      noticed = null;
    } catch (error) {
      if (!(error instanceof WriterUpdateFailure)) throw error;
      const line = JSON.stringify({ schemaVersion: UPDATE_SCHEMA_VERSION, result: 'update-failed', code: 'writer_update_failed', checkout: checkoutRoot, runningHead, head: error.head, target: error.target, error: error.message, at: readNow().toISOString() });
      ports.stdout(line);
      if (noticed !== error.message) ports.stderr(line);
      noticed = error.message;
    }
    if (sync?.state === 'updated') {
      ports.stdout(JSON.stringify({ schemaVersion: UPDATE_SCHEMA_VERSION, result: 'updated', from: sync.from, to: sync.to, at: readNow().toISOString() }));
      return WRITER_RESTART_EXIT_CODE;
    }
    if (sync?.state === 'current') {
      const now = readNow();
      const windowState = ports.windowStatePath
        ? readProjectionPublishWindowState(ports.windowStatePath)
        : inMemoryState!;
      const decision = evaluateProjectionPublishWindow(windowConfig, windowState, now);
      let shouldPublish = decision.due;
      let publishedSha: string | null = null;
      let bypassBaseSha: string | undefined;
      if (!decision.due) {
        const freshnessEval = ports.checkFreshness
          ? await ports.checkFreshness(now)
          : evaluateRepositoryFreshnessGate(checkoutRoot, checkoutRoot, env, now);
        if (freshnessEval.wouldFail) {
          shouldPublish = true;
          publishedSha = freshnessEval.baseSha ?? null;
          bypassBaseSha = freshnessEval.baseSha && SHA_HEX_PATTERN.test(freshnessEval.baseSha)
            ? freshnessEval.baseSha
            : undefined;
        } else {
          ports.stdout(JSON.stringify({
            schemaVersion: UPDATE_SCHEMA_VERSION,
            result: 'skipped',
            reason: decision.reason,
            freshness: freshnessEval.freshness,
            nextAt: decision.next_at,
            ...(freshnessEval.baseSha !== undefined ? { baseSha: freshnessEval.baseSha } : {}),
            at: now.toISOString(),
          }));
        }
      }
      if (shouldPublish) {
        const verifiedState = ports.verifiedStatePath
          ? readProjectionVerifiedPublishState(ports.verifiedStatePath)
          : inMemoryVerifiedState!;
        const { outcome, preStatusOutcome } = await publishOnceWithCodeGraphRecovery({
          publishOnce: () => ports.publishOnce(bypassBaseSha !== undefined ? { baseSha: bypassBaseSha } : undefined),
          readPublishStatus: ports.readPublishStatus,
          recoverCodeGraph: ports.recoverCodeGraph,
          ...(bypassBaseSha !== undefined ? { expectedBaseSha: bypassBaseSha } : {}),
          onRecoveryError: (error, baseSha) => {
            ports.stderr(JSON.stringify({
              schemaVersion: UPDATE_SCHEMA_VERSION,
              result: 'codegraph-recovery-failed',
              ...(baseSha !== null ? { baseSha } : {}),
              error: error instanceof Error ? error.message : String(error),
              at: now.toISOString(),
            }));
          },
        });
        const evaluation = await verifyPublishOutcome(outcome, preStatusOutcome, verifiedState, {
          ...(bypassBaseSha !== undefined ? { expectedBaseSha: bypassBaseSha } : {}),
          revalidateCoverage,
        });
        if (evaluation.verified) {
          const nextState = recordProjectionPublishWindowSuccess(
            windowConfig,
            windowState,
            now,
            evaluation.baseSha ?? publishedSha,
          );
          if (ports.windowStatePath) {
            writeProjectionPublishWindowState(ports.windowStatePath, nextState);
          } else {
            inMemoryState = nextState;
          }
          const nextVerifiedState = buildRecordedVerifiedState(evaluation, now);
          if (nextVerifiedState) {
            if (ports.verifiedStatePath) {
              writeProjectionVerifiedPublishState(ports.verifiedStatePath, nextVerifiedState);
            } else {
              inMemoryVerifiedState = nextVerifiedState;
            }
          }
        } else {
          ports.stdout(JSON.stringify({
            schemaVersion: UPDATE_SCHEMA_VERSION,
            result: 'publish-unverified',
            baseSha: evaluation.actualBaseSha,
            at: now.toISOString(),
          }));
        }
      }
    }
    if (await ports.wait()) return 0;
  }
}

/**
 * Runs the pinned archctx from the repo-harness package against `repoRoot`.
 * archctx derives the writer repository from its cwd, so the cwd is the target repo, not the package.
 */
export async function runArchitectureWriter(
  repoRoot: string,
  mode: string,
  env: NodeJS.ProcessEnv,
  options: ArchitectureWriterOptions = {},
): Promise<number> {
  const args = architectureWriterArgs(mode, env.ARCHCONTEXT_STATE_DIR, options);
  const archctxRepoRoot = ensureIsolatedWriterRepository(env.ARCHCONTEXT_STATE_DIR!, repoRoot);
  const writerExecEnv = buildWriterGitTransportEnv(repoRoot, archctxRepoRoot, env);
  if (mode === 'status') return runArchctx(archctxRepoRoot, args, writerExecEnv);
  const verifiedStatePath = projectionVerifiedPublishStatePath(env.ARCHCONTEXT_STATE_DIR!, repoRoot);
  const packageRoot = realpathSync(fileURLToPath(new URL('../../..', import.meta.url)));
  const revalidateCoverage = options.revalidateCoverage
    ?? ((target: ProjectionRevalidationTarget) => revalidateProjectionBaseCoverage(repoRoot, target, env));
  const readStatus = () => runArchctxProcess(
    archctxRepoRoot,
    architectureWriterArgs('status', env.ARCHCONTEXT_STATE_DIR),
    writerExecEnv,
    true,
    false,
  );
  const recoverIsolatedWriterCodeGraph = async ({
    baseSha,
    statusStdout,
  }: {
    readonly baseSha: string | null;
    readonly statusStdout?: string;
  }): Promise<boolean> => {
    let resolvedStatusStdout = statusStdout;
    if (resolvedStatusStdout === undefined) {
      const status = await readStatus();
      if (status.exitCode !== 0) return false;
      resolvedStatusStdout = status.stdout;
    }
    return recoverReleaseProjectionCodeGraph({
      stateDir: env.ARCHCONTEXT_STATE_DIR!,
      statusStdout: resolvedStatusStdout,
      expectedBaseSha: baseSha ?? '',
      consumerRoot: packageRoot,
      env,
    }).recovered;
  };
  if (mode === 'once') {
    const existingVerified = readProjectionVerifiedPublishState(verifiedStatePath);
    const { outcome, preStatusOutcome } = await publishOnceWithCodeGraphRecovery({
      publishOnce: () => runArchctxProcess(archctxRepoRoot, args, writerExecEnv, true, false),
      readPublishStatus: readStatus,
      recoverCodeGraph: recoverIsolatedWriterCodeGraph,
      expectedBaseSha: options.baseSha,
      onRecoveryError: (error) => {
        process.stderr.write(`rh arch projection publish once codegraph recovery failed: ${error instanceof Error ? error.message : String(error)}\n`);
      },
    });
    if (outcome.stdout.length > 0) {
      process.stdout.write(outcome.stdout);
    }
    const evaluation = await verifyPublishOutcome(outcome, preStatusOutcome, existingVerified, {
      expectedBaseSha: options.baseSha,
      revalidateCoverage,
    });
    if (outcome.exitCode === 0 && evaluation.verified) {
      const nextVerifiedState = buildRecordedVerifiedState(evaluation, new Date());
      if (nextVerifiedState) {
        writeProjectionVerifiedPublishState(verifiedStatePath, nextVerifiedState);
      }
    }
    if (options.baseSha !== undefined && outcome.exitCode === 0 && !evaluation.verified) {
      const detail = evaluation.baseShaMismatch
        ? `base SHA mismatch (expected ${options.baseSha}, got ${evaluation.actualBaseSha ?? 'none'})`
        : `unverified or partial projection outcome for ${options.baseSha}`;
      process.stderr.write(`rh arch projection publish once failed: ${detail}\n`);
      return 1;
    }
    return outcome.exitCode;
  }
  const windowConfig = resolveProjectionPublishWindowConfig(env);
  const windowStatePath = projectionPublishWindowStatePath(env.ARCHCONTEXT_STATE_DIR!, repoRoot);
  const checkoutRoot = packageRoot;
  const git = (args: string[]) => gitExecFileSync(['-C', checkoutRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const topLevel = (() => { try { return realpathSync(git(['rev-parse', '--show-toplevel'])); } catch { return null; } })();
  if (!process.versions.bun || topLevel !== checkoutRoot || !isRepoHarnessSourceCheckout(checkoutRoot)) {
    throw new Error(`publish follow runs only under bun from a repo-harness Git source checkout; ${checkoutRoot} is not one`);
  }
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    return await followArchitectureWriter(checkoutRoot, git(['rev-parse', 'HEAD']), process.execPath, {
      publishOnce: (publishOpts) => runArchctxWithStdout(
        archctxRepoRoot,
        architectureWriterArgs('once', env.ARCHCONTEXT_STATE_DIR, {
          ...options,
          ...(publishOpts?.baseSha !== undefined ? { baseSha: publishOpts.baseSha } : {}),
        }),
        writerExecEnv,
      ),
      readPublishStatus: readStatus,
      wait: () => (stopped ? Promise.resolve(true) : waitOrStop()),
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`),
      env,
      windowConfig,
      windowStatePath,
      verifiedStatePath,
      checkFreshness: (at) => evaluateRepositoryFreshnessGate(repoRoot, checkoutRoot, env, at),
      revalidateCoverage,
      recoverCodeGraph: recoverIsolatedWriterCodeGraph,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function runArchctx(repoRoot: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return (await runArchctxProcess(repoRoot, args, env, false)).exitCode;
}

async function runArchctxWithStdout(repoRoot: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  return runArchctxProcess(repoRoot, args, env, true, true);
}

async function runArchctxProcess(
  repoRoot: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  captureStdout: boolean,
  echoStdout = captureStdout,
): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  const provider = resolvePackageLocalArchctx();
  const node = resolveCompatibleNodeRuntime(env);
  const child = spawn(node, [provider.binaryPath, ...args], {
    cwd: repoRoot,
    env,
    stdio: captureStdout ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  const chunks: Buffer[] = [];
  let settled = false;
  const onStdoutData = (chunk: Buffer | string) => {
    if (settled) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    chunks.push(buf);
    if (echoStdout) process.stdout.write(buf);
  };
  if (captureStdout && child.stdout) {
    child.stdout.on('data', onStdoutData);
  }
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    return await new Promise<{ readonly exitCode: number; readonly stdout: string }>((resolveExit, reject) => {
      let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
      let exitCodeSeen: number | undefined;
      const clearDrainTimer = () => {
        if (exitDrainTimer !== undefined) {
          clearTimeout(exitDrainTimer);
          exitDrainTimer = undefined;
        }
      };
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearDrainTimer();
        child.stdout?.off('data', onStdoutData);
        if (child.stdout && !child.stdout.destroyed) {
          child.stdout.destroy();
        }
        resolveExit({ exitCode: code ?? 1, stdout: Buffer.concat(chunks).toString('utf8') });
      };
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearDrainTimer();
        child.stdout?.off('data', onStdoutData);
        reject(error);
      });
      if (captureStdout) {
        child.once('exit', (code) => {
          exitCodeSeen = code ?? 1;
          exitDrainTimer = setTimeout(() => {
            finish(exitCodeSeen ?? 1);
          }, ARCHCTX_STDOUT_DRAIN_AFTER_EXIT_MS);
        });
      }
      child.once('close', (code) => finish(code ?? exitCodeSeen ?? 1));
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function waitOrStop(): Promise<boolean> {
  return new Promise((resolveWait) => {
    const finish = (stop: boolean) => {
      clearTimeout(timer);
      process.off('SIGINT', stopNow);
      process.off('SIGTERM', stopNow);
      resolveWait(stop);
    };
    const stopNow = () => finish(true);
    const timer = setTimeout(() => finish(false), FOLLOW_INTERVAL_MS);
    process.on('SIGINT', stopNow);
    process.on('SIGTERM', stopNow);
  });
}
