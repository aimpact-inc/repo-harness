import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  HostConfigError,
  type HostPath,
} from '../../../core/host-config/types';
import {
  hostConfigPaths,
  resolveHostPath,
} from '../store';
import { antigravityAgentRoot, antigravitySkillRoot } from '../../host-skill-roots';
import { requireHome } from '../../repo-harness-home';
import { canonicalAntigravityDir } from '../path-records';

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The one strict UTF-8 reading of a host file: a planner that edits its text reads it the same way. */
export function decode(bytes: Buffer | null, path: string): string {
  try { return bytes === null ? '' : UTF8.decode(bytes); }
  catch { throw new HostConfigError('host_config_invalid_state', `not UTF-8 text: ${path}`); }
}

export const ANTIGRAVITY_HOOK_SELECTOR = 'repo-harness';

export function antigravityHooksPathAt(home: string): string {
  return join(home, '.gemini', 'config', 'hooks.json');
}

export function antigravityGlobalRulesPathAt(home: string): string {
  return join(home, '.gemini', 'config', 'AGENTS.md');
}

export function antigravityMcpConfigPathAt(home: string): string {
  return join(home, '.gemini', 'config', 'mcp_config.json');
}

export function antigravityHooksPath(env: NodeJS.ProcessEnv): string {
  return antigravityHooksPathAt(requireHome(env));
}

export function antigravityGlobalRulesPath(env: NodeJS.ProcessEnv): string {
  return antigravityGlobalRulesPathAt(requireHome(env));
}

export function antigravityMcpConfigPath(env: NodeJS.ProcessEnv): string {
  return antigravityMcpConfigPathAt(requireHome(env));
}

export function antigravitySkillsDirPath(env: NodeJS.ProcessEnv): string {
  return antigravitySkillRoot(requireHome(env));
}

export function antigravityAgentsDirPath(env: NodeJS.ProcessEnv): string {
  return antigravityAgentRoot(requireHome(env));
}

/** Canonicalize HOME only. The configuration entries below it must never resolve through links. */
export function antigravityHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return antigravityHooksPathAt(resolveHostPath(paths, requireHome(env))) as HostPath;
}

export function antigravityGlobalRulesHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return antigravityGlobalRulesPathAt(resolveHostPath(paths, requireHome(env))) as HostPath;
}

export function antigravityMcpConfigHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return antigravityMcpConfigPathAt(resolveHostPath(paths, requireHome(env))) as HostPath;
}

export function antigravitySkillsDirHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return canonicalAntigravityDir(resolveHostPath(paths, requireHome(env)), 'skills') as HostPath;
}

export function antigravityAgentsDirHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return canonicalAntigravityDir(resolveHostPath(paths, requireHome(env)), 'agents') as HostPath;
}

/** Codex selects the first nonblank document. The caller owns file admission and read failures. */
export function selectCodexContext(directory: string, read: (path: string) => string | null): { path: string; text: string } | null {
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    const path = join(directory, name);
    const text = read(path);
    if (text?.trim()) return { path, text };
  }
  return null;
}

// Pi 1.6.0 resource-loader.js, loadContextFileFromDir, selects the first readable regular file.
const PI_CONTEXT_OVERRIDE = 'AGENTS.override.md';
const PI_CONTEXT_FILE = 'AGENTS.md';
const PI_CONTEXT_FALLBACKS = ['AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'] as const;

export function piGlobalRulesPathAt(home: string): string {
  return join(home, '.pi', 'agent', PI_CONTEXT_FILE);
}

function readablePiContext(path: string): boolean {
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch { return false; }
}

export function piContextFallback(path: string, omit?: string): string | undefined {
  return PI_CONTEXT_FALLBACKS.map(name => join(dirname(path), name)).find(candidate =>
    readablePiContext(candidate) && (omit === undefined || realpathSync.native(candidate) !== omit));
}

export function piContextOverride(path: string): string | undefined {
  const override = join(dirname(path), PI_CONTEXT_OVERRIDE);
  return readablePiContext(override) ? override : undefined;
}

/** Call after the Pi path guard, before reading or writing AGENTS.md. */
export function piRulesPrecedenceConflict(path: string): string | null {
  const override = piContextOverride(path);
  if (override !== undefined) return `${override} takes precedence over ${path} in Pi`;
  const fallback = readablePiContext(path) ? undefined : piContextFallback(path);
  return fallback === undefined ? null : `${path} would take precedence over ${fallback} in Pi`;
}

export function piGlobalRulesHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return piGlobalRulesPathAt(resolveHostPath(paths, requireHome(env))) as HostPath;
}
