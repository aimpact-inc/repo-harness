import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isAdvisoryObserverModel } from '../../core/board/advisory';
import {
  SHADOW_ADVISORY_LOCK_RELATIVE_PATH,
  SHADOW_ADVISORY_STATE_RELATIVE_PATH,
  ShadowAdvisoryError,
  decodeShadowAdvisoryConfig,
  defaultShadowAdvisoryConfig,
  normalizeShadowAdvisoryPrefix,
  type ShadowAdvisoryConfigV1,
} from '../../core/board/shadow-advisory-config';
import { publishFileByRename } from '../atomic-append';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { withExclusiveDirectoryLock } from '../locking/exclusive-directory-lock';

export interface ShadowAdvisoryConfigReadV1 {
  readonly path: string;
  readonly exists: boolean;
  readonly config: ShadowAdvisoryConfigV1;
}

export interface WriteShadowAdvisoryConfigInput {
  readonly repoRoot: string;
  readonly enabled: boolean;
  readonly observerModel?: string;
  readonly includePrefixes?: readonly string[];
  readonly excludePrefixes?: readonly string[];
  readonly now?: Date;
}

function assertSafeLocalPath(target: string): void {
  const dir = dirname(target);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
    throw new ShadowAdvisoryError('shadow_advisory_store_failed', `shadow advisory directory is not a regular directory: ${dir}`);
  }
  const fileStat = lstatSync(target, { throwIfNoEntry: false });
  if (fileStat !== undefined && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new ShadowAdvisoryError('shadow_advisory_store_failed', `shadow advisory state path is not a regular file: ${target}`);
  }
}

function resolveCommonDir(repoRoot: string): string {
  try {
    return resolveGitCommonDirectory(repoRoot);
  } catch (error) {
    throw new ShadowAdvisoryError(
      'shadow_advisory_store_failed',
      `cannot resolve git common directory for ${repoRoot}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readConfigAtPath(path: string): ShadowAdvisoryConfigReadV1 {
  assertSafeLocalPath(path);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { path, exists: false, config: defaultShadowAdvisoryConfig() };
    }
    throw new ShadowAdvisoryError(
      'shadow_advisory_store_failed',
      `failed to read shadow advisory config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_state', `shadow advisory config at ${path} is not valid JSON`);
  }
  return { path, exists: true, config: decodeShadowAdvisoryConfig(parsed) };
}

function normalizeUniquePrefixes(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const value of values) {
    const next = normalizeShadowAdvisoryPrefix(value);
    if (!seen.has(next)) {
      seen.add(next);
      normalized.push(next);
    }
  }
  return normalized;
}

export function shadowAdvisoryStatePath(repoRoot: string): string {
  return join(resolveCommonDir(repoRoot), SHADOW_ADVISORY_STATE_RELATIVE_PATH);
}

export function readShadowAdvisoryConfig(repoRoot: string): ShadowAdvisoryConfigReadV1 {
  return readConfigAtPath(shadowAdvisoryStatePath(repoRoot));
}

export function writeShadowAdvisoryConfig(input: WriteShadowAdvisoryConfigInput): ShadowAdvisoryConfigReadV1 & { readonly exists: true } {
  if (input.observerModel !== undefined && !isAdvisoryObserverModel(input.observerModel)) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', 'observer model is invalid');
  }
  const includePrefixes = input.includePrefixes === undefined ? undefined : normalizeUniquePrefixes(input.includePrefixes);
  const excludePrefixes = input.excludePrefixes === undefined ? undefined : normalizeUniquePrefixes(input.excludePrefixes);
  const commonDir = resolveCommonDir(input.repoRoot);
  const targetPath = join(commonDir, SHADOW_ADVISORY_STATE_RELATIVE_PATH);

  return withExclusiveDirectoryLock(commonDir, SHADOW_ADVISORY_LOCK_RELATIVE_PATH, () => {
    const current = readConfigAtPath(targetPath).config;
    const next: ShadowAdvisoryConfigV1 = {
      protocol: 1,
      enabled: input.enabled,
      observer_model: input.observerModel ?? current.observer_model,
      include_prefixes: includePrefixes ?? current.include_prefixes,
      exclude_prefixes: excludePrefixes ?? current.exclude_prefixes,
      updated_at: (input.now ?? new Date()).toISOString(),
    };
    const temporary = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    publishFileByRename(targetPath, Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8'), temporary);
    return { path: targetPath, exists: true, config: next };
  });
}
