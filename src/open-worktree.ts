import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { dialog, type BrowserWindow } from 'electron';
import { decodeCliErrorCode, decodeOpenRequest, decodeWorktreePath, type OpenWorktreeRequest } from './native-contract.js';

export const WORKTREE_PATH_TIMEOUT_MS = 10_000;
const OUTPUT_MAX_CHARS = 16_384;
const TERMINAL_APP = 'Terminal';

type OpenFailureCode = 'open_request_invalid' | 'cli_not_found' | 'worktree_path_failed' | 'worktree_path_invalid' | 'open_failed';

class OpenFailure extends Error {
  constructor(readonly code: OpenFailureCode, readonly nextAction: string, readonly detail: string) {
    super(`${code}: ${detail}`);
  }
}

export interface OpenWorktreeContext {
  readonly window: BrowserWindow;
  readonly env: Readonly<Record<string, string>>;
  readonly preferencesFile: string;
}

/** Runs one page request to its end. Every failure shows a native dialog; the promise never rejects. */
export async function openWorktree(value: unknown, context: OpenWorktreeContext): Promise<void> {
  try {
    const request = decodeOpenRequest(value);
    if (request === null) throw new OpenFailure('open_request_invalid', 'Reload the console, then try again.', 'The page sent a request that is not a registered repository and worktree id with a terminal or editor target.');
    const path = await lookUpPath(request, context.env);
    const app = request.target === 'terminal' ? TERMINAL_APP : await editorApp(context);
    if (app === null) return;
    await launch(app, path, request.target);
  } catch (error) {
    const failure = error instanceof OpenFailure
      ? error
      : new OpenFailure('open_failed', 'Try again. If it fails again, reopen the app.', error instanceof Error ? error.message : String(error));
    console.error(`Cannot open worktree: ${failure.message}`);
    if (!context.window.isDestroyed()) {
      void dialog.showMessageBox(context.window, {
        type: 'error',
        message: `Repo Harness cannot open the worktree (${failure.code})`,
        detail: `${failure.nextAction}\n\n${failure.detail}`,
      });
    }
  }
}

interface ProcessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(command: string, args: readonly string[], options: { readonly env?: Readonly<Record<string, string>>; readonly timeoutMs?: number }): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: options.timeoutMs, killSignal: 'SIGKILL' });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout = (stdout + chunk).slice(0, OUTPUT_MAX_CHARS); });
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(0, OUTPUT_MAX_CHARS); });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function lookUpPath(request: OpenWorktreeRequest, env: Readonly<Record<string, string>>): Promise<string> {
  let result: ProcessResult;
  try {
    result = await run('repo-harness', ['worktrees', 'path', '--repository', request.repository_id, '--worktree', request.worktree_id], { env, timeoutMs: WORKTREE_PATH_TIMEOUT_MS });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new OpenFailure('cli_not_found', 'Install repo-harness so that "repo-harness" runs in Terminal, then reopen the app.', 'repo-harness is not on the login shell PATH');
    }
    throw new OpenFailure('worktree_path_failed', 'Try again. If it fails again, reopen the app.', error instanceof Error ? error.message : String(error));
  }
  if (result.code !== 0) {
    const cliCode = decodeCliErrorCode(result.stderr);
    const status = result.signal === 'SIGKILL' ? `no answer within ${WORKTREE_PATH_TIMEOUT_MS} ms` : `exit ${result.signal ?? result.code}`;
    throw new OpenFailure('worktree_path_failed',
      'Reload the Worktrees page. If the worktree is still listed, run "repo-harness worktrees list" in Terminal to check it.',
      cliCode === null ? `repo-harness worktrees path: ${status}` : `repo-harness worktrees path: ${cliCode}`);
  }
  const path = decodeWorktreePath(result.stdout, request);
  if (path === null) throw new OpenFailure('worktree_path_invalid', 'Run "repo-harness update", then reopen the app.', 'repo-harness worktrees path did not return the requested worktree with an absolute path');
  return path;
}

async function launch(app: string, path: string, target: OpenWorktreeRequest['target']): Promise<void> {
  const result = await run('/usr/bin/open', ['-a', app, path], {});
  if (result.code === 0) return;
  throw new OpenFailure('open_failed',
    target === 'terminal' ? 'Check that Terminal opens, then try again.' : 'Choose another editor with Repo Harness > Choose Editor…, then try again.',
    `open -a ${app}: ${result.stderr.trim() || `exit ${result.signal ?? result.code}`}`);
}

/** The stored editor app, or the one the user picks now. `null` when the user cancels the picker. */
async function editorApp(context: OpenWorktreeContext): Promise<string | null> {
  return await readEditorPreference(context.preferencesFile) ?? await chooseEditor(context.window, context.preferencesFile);
}

async function readEditorPreference(file: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw invalidPreferences(file, error instanceof Error ? error.message : String(error));
  }
  let preferences: unknown;
  try { preferences = JSON.parse(text); } catch { throw invalidPreferences(file, 'the file is not JSON'); }
  const editor = typeof preferences === 'object' && preferences !== null && !Array.isArray(preferences)
    ? (preferences as Record<string, unknown>).editor_app
    : undefined;
  if (typeof editor !== 'string' || !editor.startsWith('/') || !editor.endsWith('.app')) throw invalidPreferences(file, 'editor_app is not the absolute path of an .app bundle');
  return editor;
}

function invalidPreferences(file: string, reason: string): OpenFailure {
  return new OpenFailure('open_failed', `Fix or delete ${file}, or use Repo Harness > Choose Editor….`, `${file}: ${reason}`);
}

/** Asks for an editor app and stores it. `null` when the user cancels. */
export async function chooseEditor(window: BrowserWindow, preferencesFile: string): Promise<string | null> {
  const choice = await dialog.showOpenDialog(window, {
    title: 'Choose Editor',
    defaultPath: '/Applications',
    properties: ['openFile'],
    filters: [{ name: 'Applications', extensions: ['app'] }],
  });
  const editor = choice.filePaths[0];
  if (choice.canceled || editor === undefined) return null;
  await mkdir(dirname(preferencesFile), { recursive: true });
  await writeFile(preferencesFile, `${JSON.stringify({ editor_app: editor }, null, 2)}\n`);
  return editor;
}
