import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, shell, type IpcMainInvokeEvent } from 'electron';
import { AttentionPoller } from './attention.js';
import { errorPageUrl } from './error-page.js';
import { consoleUrl, parseDeepLink } from './native-contract.js';
import { chooseEditor, openWorktree } from './open-worktree.js';
import { navigationTarget } from './startup-contract.js';
import { readLoginShellEnvironment, ServerProcess, type StartupFailure } from './startup.js';

const OPEN_WORKTREE_CHANNEL = 'repo-harness:open-worktree';

let server: ServerProcess | null = null;
let poller: AttentionPoller | null = null;
let mainWindow: BrowserWindow | null = null;
let quitting = false;
let showingError = false;
/** Set when the first console load finished; deep links load at once from then on. */
let consoleOrigin: string | null = null;
/** The latest deep link that arrived before the first console load finished. */
let pendingFragment: string | null = null;

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    title: 'Repo Harness',
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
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
  showingError = true;
  poller?.stop();
  if (!window.isDestroyed()) {
    void window.loadURL(errorPageUrl(failure)).catch(error => console.error('Cannot display startup failure:', error));
  }
}

function focusWindow(): void {
  if (mainWindow === null || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Loads a console fragment in the running window; failures stay in the log. */
function loadConsole(fragment: string): void {
  if (mainWindow === null || mainWindow.isDestroyed() || consoleOrigin === null || showingError) return;
  focusWindow();
  void mainWindow.loadURL(consoleUrl(consoleOrigin, fragment)).catch(error => console.error('Cannot load console page:', error));
}

function openDeepLink(url: string): void {
  const fragment = parseDeepLink(url);
  if (fragment === null) return console.error(`Ignored deep link: not repo-harness://console/#<fragment>: ${url.slice(0, 200)}`);
  if (showingError) return console.error('Ignored deep link: the console is not running');
  if (consoleOrigin === null) pendingFragment = fragment;
  else loadConsole(fragment);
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

/** Only the window's main frame on the server origin may open a worktree. */
function handleOpenWorktree(window: BrowserWindow, origin: string, env: Readonly<Record<string, string>>): void {
  ipcMain.handle(OPEN_WORKTREE_CHANNEL, (event: IpcMainInvokeEvent, request: unknown) => {
    const frame = event.senderFrame;
    const trusted = !window.isDestroyed() && event.sender === window.webContents && frame !== null && frame.parent === null
      && URL.parse(frame.url)?.origin === origin;
    return openWorktree(trusted ? request : null, { window, env, preferencesFile: preferencesFile() });
  });
}

function preferencesFile(): string {
  return join(app.getPath('userData'), 'preferences.json');
}

function installMenu(): void {
  const chooseEditorItem = {
    label: 'Choose Editor…',
    click: () => {
      if (mainWindow === null || mainWindow.isDestroyed()) return;
      const window = mainWindow;
      chooseEditor(window, preferencesFile()).catch(error => {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`Cannot store the editor choice: ${detail}`);
        void dialog.showMessageBox(window, { type: 'error', message: 'Repo Harness cannot store the editor choice', detail });
      });
    },
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' }, { type: 'separator' },
        chooseEditorItem, { type: 'separator' },
        { role: 'services' }, { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]));
}

async function start(): Promise<void> {
  if (quitting) return;
  installMenu();
  const window = mainWindow = createWindow();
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
  const origin = started.value.origin;
  keepOnOrigin(window, origin);
  handleOpenWorktree(window, origin, env.value);
  const fragment = pendingFragment;
  pendingFragment = null;
  try {
    // start() validated this origin; install guards before its redirects can run.
    await window.loadURL(fragment === null ? origin : consoleUrl(origin, fragment));
  } catch (error) {
    if (quitting || serverExited) return;
    child.stop();
    showFailure(window, {
      code: 'serve_load_failed',
      next_action: 'Reopen the app to start a new server.',
      detail: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (quitting || serverExited) return;
  consoleOrigin = origin;
  poller = new AttentionPoller(origin, () => {
    focusWindow();
    loadConsole('home');
  });
  poller.start();
  // A link that arrived during the first load wins over the one the load used.
  if (pendingFragment !== null) {
    loadConsole(pendingFragment);
    pendingFragment = null;
  }
}

function stopServer(): void {
  quitting = true;
  poller?.stop();
  server?.stop();
}

// macOS delivers a link that launched the app before `ready`, so the listener is registered first.
app.on('open-url', (event, url) => {
  event.preventDefault();
  openDeepLink(url);
});

// A second instance quits before it reads the environment or starts a server.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusWindow);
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
}
