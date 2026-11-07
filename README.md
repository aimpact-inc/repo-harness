# repo-harness-desktop
Desktop shell for the repo-harness Operator console (Electron; loads the server that the installed CLI starts)

## How it starts

1. Reads the login shell environment once: `$SHELL -ilc` prints a random marker, `/usr/bin/env -0` and the marker again. A Finder or Dock launch has only the system PATH, so the CLI and its tools come from this environment. A timeout or a missing marker shows an error code; the shell never guesses a PATH.
2. Starts `repo-harness operator serve --port 0` with that environment and reads the first stdout line, `http://127.0.0.1:<port>`.
3. `GET /healthz` must answer `protocol` 2 (the desktop integration contract of repo-harness). Any other protocol stops the server and shows the repair: an older server asks for `repo-harness update`, a newer one for a newer desktop app.
4. Loads the validated server origin in a sandboxed window with an in-memory session. Main-frame navigation, subframe navigation and server redirects (including redirects from the initial load) stay on that origin. Other http(s) URLs open in the default browser; other schemes are denied. New windows are denied, with external http(s) targets sent to the browser. Session permission checks and requests deny every permission.
5. Closing the window quits the app. Window closure, `will-quit`, `quit` (including `app.exit()`), process `exit`, main-process SIGTERM/SIGINT/SIGHUP and uncaught exceptions stop the server with SIGTERM. Signal and exception handlers then exit the app. SIGKILL and native crashes cannot run this cleanup: server-owned parent-death handling is a follow-up in repo-harness, outside D1.
6. A server exit during startup cancels the health request and stops startup with `serve_exited`. An exit before or during the initial page load keeps the server-exit error page; a rejected load cannot overwrite it. A page-load failure while the server is running stops it and shows `serve_load_failed`. There is no automatic retry.

## Develop

```bash
bun install
bun run typecheck
bun test
bun run start      # build and run with Electron
bun run package    # unsigned arm64 app in out/Repo Harness-darwin-arm64/
```

Launch the packaged app the way a user does, so it does not inherit the terminal environment (`open` passes it on):

```bash
osascript -e 'tell application "Finder" to open (POSIX file "'"$PWD"'/out/Repo Harness-darwin-arm64/Repo Harness.app" as alias)'
```

The build has no signing, notarization or auto-update.

## Host acceptance checks (coordinator)

`bun run typecheck` and `bun test` cover types and pure startup/navigation rules. They do not launch Electron or exercise the installed CLI. Run the following on the host with a disposable HOME and a controlled protocol-2 CLI fixture for failure cases:

- From the Finder-launched packaged app, inspect the visible Operator page and perform a token-checked write on that same instance. An `env -i` launch is separate evidence.
- Verify same-origin links, redirects and frames work. Try another http(s) origin via a main-frame link/location change, a subframe link/location change, a newly inserted iframe, a 30x redirect in each frame, and a redirect from the initial page load. Each external URL must open only once in the default browser and never load in the app's main frame or subframes. Try `window.open` with same-origin, external http(s) and non-http(s) targets; no child window may be created. Non-http(s) navigation must stay blocked, while the shell-owned error page still loads.
- Exercise permission queries and requests (for example geolocation, notifications and camera/microphone) from the server page and a same-origin frame. All must be denied without a prompt.
- Record the server PID and port on each fresh launch. Close the window, quit normally, call `app.exit()` in the main process, call `process.exit()`, send each of SIGTERM/SIGINT/SIGHUP to the main PID, and throw an uncaught main-process exception. After every case, verify the app exits and the recorded server PID and listening port disappear. Repeat window closure during startup to check that no late server is started.
- With the isolated fixture, exit before the URL line, while `/healthz` is pending, immediately after a successful health response, and while the initial page load is pending. Verify startup does not continue after the exit is observed, `serve_exited` remains visible after pending loads reject, and there is no retry. Also fail the page load with a live server: expect `serve_load_failed` and server shutdown.
