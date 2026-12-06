import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ArchctxProviderOptions } from '../../core/architecture/contracts';
import {
  SLICE_FORMATS,
  SliceError,
  renderArchitectureSliceHtml,
  renderArchitectureSliceLlms,
  selectArchitectureSlice,
  type SliceFormat,
  type SliceHideField,
  type SliceReferencePolicy,
} from '../../core/architecture/module-view';
import { ArchctxClientError, type NativeContextSource } from '../../core/architecture/projection';
import { containsSecret } from '../../core/security/secret-patterns';
import { gitSpawnSync } from '../git/runner';
import { readArchitectureNativeContext } from './architecture-read';

export interface ExportArchitectureSliceOptions {
  readonly capabilities?: readonly string[];
  readonly domains?: readonly string[];
  readonly exclude?: readonly string[];
  readonly references?: SliceReferencePolicy | string;
  readonly hide?: readonly (SliceHideField | string)[];
  readonly format?: SliceFormat | string;
  readonly title?: string;
  readonly audience?: string;
  readonly ref?: string;
  readonly worktree?: boolean;
  readonly out?: string;
}

export type ExportArchitectureSliceResult =
  | { readonly ok: true; readonly exitCode: 0; readonly output: string; readonly bytes: number; readonly path?: string }
  | { readonly ok: false; readonly exitCode: 2; readonly error: string };

const SLICE_FORMAT_SET: ReadonlySet<string> = new Set(SLICE_FORMATS);

function resolveGitRoot(cwd: string): string | null {
  const result = gitSpawnSync(['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const root = result.status === 0 ? result.stdout.trim() : '';
  return root.length > 0 ? root : null;
}

function resolveGitCommit(repoRoot: string, ref: string): string | null {
  if (ref.length === 0 || ref.startsWith('-') || /[\x00-\x20]/.test(ref)) return null;
  const result = gitSpawnSync(
    ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    { encoding: 'utf8' },
  );
  const sha = result.status === 0 ? result.stdout.trim() : '';
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : null;
}

function writeAtomicUtf8(outPath: string, content: string): void {
  mkdirSync(dirname(outPath), { recursive: true });
  const tempPath = `${outPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tempPath, content, 'utf8');
    renameSync(tempPath, outPath);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

function formatSliceError(error: unknown): string {
  if (error instanceof SliceError) {
    return error.detail ? `${error.code}: ${error.detail}` : error.code;
  }
  if (error instanceof ArchctxClientError) {
    return `${error.code}: ${error.providerMessage}`;
  }
  return `slice_export_failed: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Read the repository's ArchContext native context, project the requested audience/module slice,
 * render it in the requested format, and optionally write it atomically to disk.
 */
export function exportArchitectureSlice(
  cwd: string,
  options: ExportArchitectureSliceOptions,
  providerOptions: ArchctxProviderOptions = {},
): ExportArchitectureSliceResult {
  if (options.ref !== undefined && options.worktree === true) {
    return { ok: false, exitCode: 2, error: 'slice_option_invalid: cannot specify both --ref and --worktree' };
  }

  const format = options.format ?? 'llms';
  if (typeof format !== 'string' || !SLICE_FORMAT_SET.has(format)) {
    return { ok: false, exitCode: 2, error: `slice_option_invalid: invalid format: ${String(options.format)}` };
  }

  if (options.out !== undefined && options.out.trim().length === 0) {
    return { ok: false, exitCode: 2, error: 'slice_option_invalid: --out path must not be empty' };
  }

  const repoRoot = resolveGitRoot(cwd);
  if (repoRoot === null) {
    return { ok: false, exitCode: 2, error: 'slice_ref_invalid: not inside a Git worktree' };
  }

  let source: NativeContextSource;
  if (options.worktree === true) {
    source = { kind: 'worktree' };
  } else {
    const targetRef = options.ref ?? 'HEAD';
    const commit = resolveGitCommit(repoRoot, targetRef);
    if (commit === null) {
      return { ok: false, exitCode: 2, error: `slice_ref_invalid: ${targetRef}` };
    }
    source = { kind: 'ref', commit };
  }

  try {
    const context = readArchitectureNativeContext(repoRoot, source, providerOptions);
    const slice = selectArchitectureSlice(context, {
      capabilities: options.capabilities,
      domains: options.domains,
      exclude: options.exclude,
      references: options.references as SliceReferencePolicy | undefined,
      hide: options.hide as readonly SliceHideField[] | undefined,
      title: options.title,
      audience: options.audience,
    });

    let rendered: string;
    switch (format as SliceFormat) {
      case 'llms':
        rendered = renderArchitectureSliceLlms(slice, 'compact');
        break;
      case 'llms-full':
        rendered = renderArchitectureSliceLlms(slice, 'full');
        break;
      case 'html':
        rendered = renderArchitectureSliceHtml(slice);
        break;
      case 'json': {
        rendered = `${JSON.stringify(slice, null, 2)}\n`;
        if (containsSecret(rendered)) {
          throw new SliceError('slice_secret_detected', 'rendered JSON slice contains a secret pattern');
        }
        break;
      }
    }

    const bytes = Buffer.byteLength(rendered, 'utf8');
    if (options.out !== undefined) {
      const outPath = resolve(cwd, options.out);
      writeAtomicUtf8(outPath, rendered);
      return { ok: true, exitCode: 0, output: `wrote ${bytes} bytes to ${outPath}\n`, bytes, path: outPath };
    }
    return { ok: true, exitCode: 0, output: rendered, bytes };
  } catch (error) {
    return { ok: false, exitCode: 2, error: formatSliceError(error) };
  }
}
