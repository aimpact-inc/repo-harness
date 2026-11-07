import { app, BrowserWindow, shell } from 'electron';
import { errorPageUrl } from './error-page.js';
import { navigationTarget } from './startup-contract.js';
import { readLoginShellEnvironment, ServerProcess, type StartupFailure } from './startup.js';

let server: ServerProcess | null = null;
let quitting = false;

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    title: 'Repo Harness',
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // In-memory session: the shell keeps no Operator data, cache or cookie on disk.
      partition: 'operator',
    },
  });
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.on('closed', stopServer);
  return window;
}

function showFailure(window: BrowserWindow, failure: StartupFailure): void {
  if (!window.isDestroyed()) {
    void window.loadURL(errorPageUrl(failure)).catch(error => console.error('Cannot display startup failure:', error));
  }
}

/** The window stays on the server origin; other links open in the default browser. */
function keepOnOrigin(window: BrowserWindow, origin: string): void {
  const openExternal = (url: string) => {
    void shell.openExternal(url).catch(error => console.error('Cannot open external link:', error));
  };
  const guard = (event: { readonly url: string; preventDefault(): void }) => {
    const target = navigationTarget(event.url, origin);
    if (target === 'server') return;
    event.preventDefault();
    if (target === 'external') openExternal(event.url);
  };
  window.webContents.on('will-navigate', guard);
  window.webContents.on('will-frame-navigate', event => {
    // Main-frame navigation is handled by will-navigate; do not open a link twice.
    if (!event.isMainFrame) guard(event);
  });
  window.webContents.on('will-redirect', guard);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (navigationTarget(url, origin) === 'external') openExternal(url);
    return { action: 'deny' };
  });
}

async function start(): Promise<void> {
  if (quitting) return;
  const window = createWindow();
  const env = await readLoginShellEnvironment();
  if (quitting) return;
  if (!env.ok) return showFailure(window, env.failure);
  const child = server = new ServerProcess(env.value);
  const started = await child.start();
  if (quitting) return;
  if (!started.ok) return showFailure(window, started.failure);
  let serverExited = false;
  child.onExit(failure => {
    serverExited = true;
    if (!quitting) showFailure(window, failure);
  });
  // onExit reports synchronously when the child exited before registration.
  if (serverExited) return;
  keepOnOrigin(window, started.value.origin);
  try {
    // start() validated this initial URL; install guards before its redirects can run.
    await window.loadURL(started.value.origin);
  } catch (error) {
    if (quitting || serverExited) return;
    child.stop();
    showFailure(window, {
      code: 'serve_load_failed',
      next_action: 'Reopen the app to start a new server.',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

function stopServer(): void {
  quitting = true;
  server?.stop();
}

// One window, one server: closing the window quits the app on macOS too.
app.on('window-all-closed', () => app.quit());
app.on('will-quit', stopServer);
// app.exit() skips will-quit, but still reaches quit and process exit.
app.on('quit', stopServer);
process.on('exit', stopServer);
for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const) {
  process.on(signal, () => {
    stopServer();
    app.exit(code);
  });
}
process.on('uncaughtException', error => {
  stopServer();
  console.error(error);
  app.exit(1);
});
void app.whenReady().then(start);
