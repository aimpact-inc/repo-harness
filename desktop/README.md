# repo-harness desktop

Native desktop app for the repo-harness Operator console, built with NSH v0.12.0 (`app/`, `nsh.json`) and a Rust host module (`ext/repo-harness-native`).

## Install

Use the [terminal installer](../README.md#quick-start) for Desktop, the global CLI and Agent integration. The macOS app normally goes in `/Applications`. If that directory is not writable and no app is there, the installer uses `~/Applications`. Linux uses the user data directory. Windows uses `%LOCALAPPDATA%\Programs`. Keep the app in its installation directory.

The installer checks the SHA-256 file, runs the bundled CLI, installs the app and connects the two global launchers to it. A directory link at the package root gives Pi and installed skills the same source. The host installer writes its managed hooks with the resolved Bun and hook paths. Review pending hooks with the host before use. External tools such as Git, GitHub CLI, Herdr and Agent clients still apply to features that use them.

Run the installer again to update the app. It preserves the previous app and restores it if host setup fails. After a complete update it keeps only the newest backup and removes the older ones. It removes only a backup that it recorded and that did not change since then. It prints the path of each other one, and you delete it. The app does not update itself. `rh update` refreshes the selected host integrations and names the installer. The application supplies its own CLI and archctx, so `rh update --version` accepts only the version of the app, and `--channel next` fails.

If the host has the CLI from `bun add -g repo-harness`, the installer moves it to a `.rh-previous-*` directory below `~/.bun/install` and prints the path. Other global Bun packages stay installed. If a step fails, the installer puts the previous CLI back. If the installer is stopped while it moves files, the `rh` command can be missing. Run the installer again: it first puts the files back. The installer deletes only its own copies and its older backups. After a stopped installation, the next run repairs the files of the command line tools and never moves an app from another account or program. A package that another process adds during a failed installation stays in a directory whose path the installer prints. The next update removes the `.rh-previous-*` directory. Take what you need from it before then. A global `archctx` stays; repo-harness does not use it. The installer refuses a launcher or a package directory that neither Bun nor Desktop created.

You can also open an extracted app without activating the terminal integration. For a terminal command in this case, use the included launcher from the target repository. On macOS, for example:

```bash
"/Applications/Repo Harness.app/Contents/Resources/rh/bin/rh" init
```

On Windows use `rh\bin\rh.cmd` under the extracted directory. On Linux use `rh/bin/rh`.

## How it starts

1. Reads the login shell environment once through `$SHELL -ilc` with a UUID marker and `/usr/bin/env -0`. This supplies the environment for external tools. The packaged host locates its own runtime relative to the executable.
2. Uses the bundled CLI to start `rh operator serve --port 0 --exit-on-stdin-close` with the captured environment and parses the single-line JSON handshake (`{"url":"http://127.0.0.1:<port>","write_token":"...","protocol":4}`).
3. Verifies `GET /healthz` (`ok: true`, `service: "repo-harness-operator"`, `protocol: 4`, `version`). The console opens only for Operator Protocol 4. A Protocol 3 server prints a URL in place of the startup JSON, so the app refuses it at startup and asks the user to update Desktop.
4. Keeps `write_token` in Rust memory (`ext/repo-harness-native/src/state.rs`). TSX reads JSON APIs directly from `127.0.0.1` (`nsh.json` restricts network capability to loopback and `openUrl` to `http`/`https`) and sends writes through `OperatorHost.postWrite`, which injects `X-Repo-Harness-Write-Token`.
5. Publishes host transitions (`starting`, `ready`, `error`, `serve_exited`, `stopped`) through a monotonic status sequence and `OperatorHost.waitStatus(after_seq)`.
6. Closes the managed server cleanly when quitting (`Application.on("quit")`, component cleanup, `libc::atexit`, and `--exit-on-stdin-close` on crashes or `SIGKILL`).

## Develop

Use `nsh` v0.12.0, Rust 1.97 or later and Bun. The debug host runs the checkout with the developer’s Bun. From `desktop/`:

```bash
(cd .. && bun install --frozen-lockfile)
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run start      # run with NSH dev host and hot reload
bun run build      # compile TSX bundle into .nsh/out/
```

### Verify the running app

CI does not start the development app. On macOS, run this command after a change that the user can see:

```bash
bun run verify:app --out /tmp/rh-shots
```

It starts the development app and this checkout's Operator off the screen, with a temporary home and one sample repository. It opens the sidebar pages in light at 1440x900 in English and in dark at 920x620 in Chinese. It fails when the app does not start, a page stays empty or keeps loading, or the app logs an error. The command saves 16 screenshots and `app.log`. Look at the screenshots, because the command does not judge the layout. The first run compiles the Rust host and can take more than 10 minutes on a busy machine. A later run takes about one minute.

The sample has no GitHub access, message service or live seats, so the pages show their unavailable states. To open one more screen, put `nsh test` steps in a file and add `--steps <file>`. The steps run last, in dark and Chinese, and must end in 30 seconds. `app` is the running app and `look("<name>")` saves a screenshot:

```ts
await app.press("id:nav-item-board");
await app.press("text:列表");
await look("board-list");
```

### Package

Run the package command on the target OS and CPU. The scripts pack the checkout, install locked production dependencies, add Bun, sign the macOS app and create the final archive. Direct `nsh package` omits the CLI. Packages go to `.nsh/out/` by default. Use `--out` with a new directory for a repeat build.

| OS | Command | Output |
| --- | --- | --- |
| macOS | `bun run package:macos` | Ad hoc signed `.app` and `.tar.gz` archive |
| Windows | `bun run package:windows` | `.zip` archive |
| Linux | `bun run package:linux` | `.tar.gz` archive |

For example, on a Mac:

```bash
bun run package:macos --out /tmp/rh-nsh-pkg
```

### Windows installer preview

The optional `windows_setup_preview` input of the Desktop workflow downloads the official NSH Setup v0.1.2 Windows x86_64 archive, verifies its pinned SHA-256, and invokes its compiler by absolute path (without changing PATH). The same package command recompiles NSH's generated `.iss` after the bundled CLI and license files are staged and the ZIP has passed its existing checks. The unsigned installer, its checksum and the upstream compiler notices are a separate CI artifact, not a release asset.

Before promotion to a release installer, test interactive installation on each supported Windows version, run the installed CLI with the bundled Bun, check native launch and exit, upgrade from a previous installation (including stale files in `rh/`), uninstall while retaining user data, and verify recovery and coexistence with the terminal ZIP installer. NSH Setup is new and the upstream compiler is unsigned; no signing or installer parity is implied by the build. The existing ZIP, release asset checks and terminal install/update path remain unchanged.

## Release assets

Each build produces `repo-harness-desktop-<os>-<arch>.tar.gz` or a Windows `.zip` and a matching `.sha256` file with the lowercase digest. The terminal installer expects both files on the same GitHub Release. The OS names are `macos`, `linux` and `windows`. The CPU names are `arm64` and `x64`. The installer stops if an asset is missing or the digest differs. Linux on arm64 has no archive. Use `bun add -g repo-harness` there.

Each archive has a `licenses` directory with the license files of the linked Rust crates, the npm packages, the fonts and Bun. `index.json` in it lists each package, also those of the bundled CLI. A package that names its license and ships no text gets the standard text from `desktop/licenses/spdx`. The package step refuses an archive with a package that has no text or no entry. The files of Bun and the fonts are in `desktop/licenses`. Update them with the version that they belong to.

## Verify the package

Each package build runs the bundled CLI with an empty home and a private PATH. It checks the Operator handshake, health, CLI version, shutdown on stdin close and the worktree command. It also fails if a license file is missing from the extracted archive.

For a native smoke test, open the extracted app with a disposable home and no global CLI. Check the repository list. Verify that the child exits on quit. A missing runtime must direct the user to reinstall Desktop, even if a global `rh` is available.
