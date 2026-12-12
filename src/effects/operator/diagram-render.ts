// The optional render capability for `rh operator diagram`. Its library, fonts and
// icons live in one directory under the harness home and never in the core
// package. `renderDiagramPass` is the one render entry: a one-shot child with a
// deadline draws one document, and the parent ends the child's process group and
// the browser's own group, then deletes the child's scratch directory.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { DocsDiagramFailure, DocsDiagramIssueV1 } from '../../core/operator/docs';
import { repoHarnessHome } from '../repo-harness-home';
import { terminateProcessGroup } from '../process-group-termination';
import { runSetupProcess, type SetupProcessRunner } from '../setup/collector';

/** The only library version the capability accepts. */
export const RENDER_LIBRARY_VERSION = '0.5.2';
export const RENDER_DEADLINE_MS = 60_000;
export const RENDER_CHILD_ENTRY = fileURLToPath(new URL('./diagram-render-worker.ts', import.meta.url));

export const renderCapabilityDir = (env: NodeJS.ProcessEnv): string => join(repoHarnessHome(env), 'operator', 'render-capability');

export type RenderCapability =
  | { readonly state: 'ready'; readonly directory: string; readonly browser: string }
  | { readonly state: 'unavailable'; readonly reason: 'capability_missing' | 'browser_missing' };

function browserCandidates(env: NodeJS.ProcessEnv): readonly string[] {
  const configured = env.REPO_HARNESS_RENDER_BROWSER;
  if (configured) return [configured];
  if (process.platform === 'darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  if (process.platform === 'win32') {
    return [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA]
      .flatMap(root => (root ? [join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []));
  }
  return ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
}

/** Reads the installation on disk. It starts no process. */
export function probeRenderCapability(env: NodeJS.ProcessEnv): RenderCapability {
  const directory = renderCapabilityDir(env);
  let version: unknown;
  try { version = (JSON.parse(readFileSync(join(directory, 'node_modules', '@eraserlabs', 'diagrams', 'package.json'), 'utf8')) as { version?: unknown }).version; }
  catch { return { state: 'unavailable', reason: 'capability_missing' }; }
  if (version !== RENDER_LIBRARY_VERSION) return { state: 'unavailable', reason: 'capability_missing' };
  const browser = browserCandidates(env).find(path => existsSync(path));
  if (browser === undefined) return { state: 'unavailable', reason: 'browser_missing' };
  return { state: 'ready', directory, browser };
}

export type RenderPassResult =
  | { readonly ok: true; readonly png: Buffer }
  | { readonly ok: false; readonly kind: 'invalid'; readonly issues: readonly DocsDiagramIssueV1[] }
  | { readonly ok: false; readonly kind: 'failed'; readonly reason: DocsDiagramFailure };

export interface RenderPassOptions {
  readonly capability: Extract<RenderCapability, { state: 'ready' }>;
  /** A parsed Eraser JSON document; the library validates it. */
  readonly document: unknown;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly deadline_ms?: number;
  readonly run_process?: SetupProcessRunner;
}

const FAILURES: readonly unknown[] = ['timeout', 'resource_missing', 'render_failed'];

/** The child's result file, checked once here; any other shape is a failed render. */
function decodeResult(text: string): RenderPassResult {
  const value = JSON.parse(text) as Record<string, unknown>;
  if (value.ok === true) {
    if (typeof value.png !== 'string') throw new Error('result PNG');
    return { ok: true, png: Buffer.from(value.png, 'base64') };
  }
  if (value.kind === 'invalid' && Array.isArray(value.issues)) {
    const issues = value.issues.slice(0, 100).map((raw: Record<string, unknown>) => ({ element: String(raw.element), field: String(raw.field), fix: String(raw.fix) }));
    return { ok: false, kind: 'invalid', issues };
  }
  if (value.kind === 'failed' && FAILURES.includes(value.reason)) return { ok: false, kind: 'failed', reason: value.reason as DocsDiagramFailure };
  throw new Error('result shape');
}

/**
 * Draws one document in a one-shot child. A deadline, an abort or a crash ends the
 * child's group and the browser's group; the scratch directory never outlives the call.
 */
export async function renderDiagramPass(options: RenderPassOptions): Promise<RenderPassResult> {
  const job = mkdtempSync(join(tmpdir(), 'repo-harness-diagram-'));
  try {
    mkdirSync(join(job, 'tmp'));
    writeFileSync(join(job, 'input.json'), JSON.stringify({ document: options.document }), { mode: 0o600 });
    const run = options.run_process ?? runSetupProcess;
    const result = await run([RENDER_CHILD_ENTRY, options.capability.directory, options.capability.browser, job], {
      cwd: options.capability.directory, service: 'diagram-render', signal: options.signal, timeout_ms: options.deadline_ms ?? RENDER_DEADLINE_MS,
      // The browser reads TMPDIR for its profile; it dies with the job directory.
      env: { PATH: options.env.PATH, HOME: options.env.HOME, USERPROFILE: options.env.USERPROFILE, TMPDIR: join(job, 'tmp'), TEMP: join(job, 'tmp'), TMP: join(job, 'tmp') },
    });
    // The browser leads its own process group on POSIX, so ending the child leaves it running.
    try {
      const pid = Number(readFileSync(join(job, 'browser.pid'), 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 1) await terminateProcessGroup(pid, 200);
    } catch { /* the child never started a browser */ }
    if (!result.ok) return { ok: false, kind: 'failed', reason: result.code === 'timeout' ? 'timeout' : 'render_failed' };
    try { return decodeResult(readFileSync(join(job, 'result.json'), 'utf8')); }
    catch { return { ok: false, kind: 'failed', reason: 'render_failed' }; }
  } finally {
    rmSync(job, { recursive: true, force: true });
  }
}
