# A0 Linux mailbox reach

The [A0 matrix](seat-mailbox-a0.md) records Linux `bwrap` results for Claude, Codex, Pi and agy. The GitHub-hosted Ubuntu 26.04 runner started all four sandbox profiles; the Colima Ubuntu 24.04 VM failed unprivileged `bwrap` setup before sandbox startup. Unwrapped controls passed all four endpoints with `read_once` in both environments. Both environments use synthetic policy-builder profiles and disposable fixtures, not live seats. A [follow-up job](https://github.com/aimpact-inc/repo-harness/actions/runs/50595493263/job/156118487730) measured the #4382 mailbox launcher comparison.

## GitHub-hosted Ubuntu runner

On 2026-12-20 at 07:02 UTC, the coordinator collected [run 50594210761, job 156114523085](https://github.com/aimpact-inc/repo-harness/actions/runs/50594210761/job/156114523085). The run checked out revision `a5c3bd21ca6e6c1dca4f3f049d38e3cde5d9d5f1`, with unchanged scripts and Linux profiles from `d2776e349`, plus a disposable test harness. The runner image was `ubuntu-26.04`, version `20261214.36.1`. The runner had Python 3.14.4, Node v24.24.0, Bun 1.4.4 and `bwrap` 0.11.1 preinstalled.

The control-only and full runs each passed the four unwrapped controls with `read_once`. All four sandbox profiles started. Each reported `read_once` for `unix_runtime` under `/var/tmp` and loopback TCP. Each returned `socket_error` with `ENOENT` for `unix_mailbox` and `unix_tmp`. The full probe exited `1` because it requires every endpoint to succeed.

| Scope | `unix_mailbox` | `unix_runtime` (`/var/tmp`) | `unix_tmp` (`/tmp` overlay) | `tcp` (`127.0.0.1`) |
| --- | --- | --- | --- | --- |
| Control | `read_once` | `read_once` | `read_once` | `read_once` |
| `bwrap_claude` | `socket_error` `ENOENT` | `read_once` | `socket_error` `ENOENT` | `read_once` |
| `bwrap_codex` | `socket_error` `ENOENT` | `read_once` | `socket_error` `ENOENT` | `read_once` |
| `bwrap_pi` | `socket_error` `ENOENT` | `read_once` | `socket_error` `ENOENT` | `read_once` |
| `bwrap_agy` | `socket_error` `ENOENT` | `read_once` | `socket_error` `ENOENT` | `read_once` |

## Service socket comparison

On 2026-12-20 at 07:16:55 UTC, the coordinator collected [run 50595493263, job 156118487730](https://github.com/aimpact-inc/repo-harness/actions/runs/50595493263/job/156118487730). Disposable probe head `afe65e38beeaed01314ef44483f0c5afad1a0804` used unmodified #4382 `d7e47cee4` `discoverMailboxSocketPath` and `effectiveSeatLaunch` on GitHub `ubuntu-26.04` with preinstalled bubblewrap `0.11.1`. All four profile launch plans (Claude, Codex, Pi, agy) contained the mailbox `--tmpfs` then `--bind` for the socket. With the host command replaced by the unchanged A0 client, all four wrapped profiles reported `read_once` for `unix_mailbox`, `unix_runtime` and loopback `tcp`, and `ENOENT` for `unix_tmp`. The controls read all four endpoints. The launcher positive assertion and the `/tmp` negative assertion passed. Python exited `1` because the wrapped profile could not reach the `/tmp` control. The test workflow failed on the original unbound baseline assertion, not on these two new assertions.

| Behavior | Hosts | `unix_mailbox` | `unix_runtime` | `unix_tmp` | `tcp` |
| --- | --- | --- | --- | --- | --- |
| Unwrapped control | All four | `read_once` | `read_once` | `read_once` | `read_once` |
| Profile launch plan | All four | mailbox `--tmpfs` then `--bind` | — | — | — |
| Wrapped A0 client | All four | `read_once` | `read_once` | `socket_error` `ENOENT` | `read_once` |

The agy plan was a dry-run, Pi used the DeepSeek test route, and no Magpie extension, real host CLI, actual credential, profile grant or real mailbox protocol ran. This is a proposed launcher profile measurement, not live hosts or shipping main.

## Socket replacement comparison

Launch the Supervisor before Linux seats and relaunch affected seats after socket replacement. The GitHub-hosted `ubuntu-26.04` job [run 50600136144, job 156132970495](https://github.com/aimpact-inc/repo-harness/actions/runs/50600136144/job/156132970495) at head `078f7f8fc1dd18337e78ec4bb23733e8b3b6c72b` measured a local Unix socket through each unchanged production launcher wrapper from #4382 (now #4402, same `d7e47cee4`) for the Claude, Codex, Pi and agy profiles. A disposable Python fixture process made the connections. No live CLI or authenticated request ran.

The same process made a fresh connection before and after a synthetic listener closed, unlinked its socket and listened again at the same path. The unwrapped control connected before replacement, after replacement and as a fresh client. All four wrapped profiles connected before replacement at inode `8562011`. A fresh connection in that process kept inode `8562011` after the listener changed to inode `8562069`, and all four returned `ECONNREFUSED`. A freshly launched client with each identical wrapper argv reached inode `8562069`.

The reconnect measurement passed with 15 rows. The overall manual job remained red with 5 pass and 1 fail from the original unbound baseline. The job waived no assertion.

This measurement does not show recovery of messages, login, a production session or live wake.

## Colima VM runner

On 2026-12-20 the coordinator ran on a Colima VM with Ubuntu 24.04, Linux `6.8.0-117-generic`, arm64, as UID 501. The coordinator extracted Node `v24.22.1` and Ubuntu package `bubblewrap 0.9.0-1ubuntu0.3` into disposable directories without installing them. Host settings were unchanged.

## Evidence

The Linux script SHA-256 is `400503bd463c882342a460572c23b0aec5ee42cc0aaf600152de79f765df04ae`.

At `2026-12-20 06:31:42 UTC` this control command exited `0`.

```sh
python3 -I seat-mailbox-a0-linux.py --control-only
```

At `2026-12-20 06:31:56 UTC`, with the extracted Node and `bwrap` on `PATH`, the complete run used the same Python script and repeated all four unwrapped controls. `unix_mailbox`, `unix_runtime`, `unix_tmp` and `tcp` each reported `read_once` with exit `0`. The production builder generated all four Linux workspace profiles.

```sh
python3 -I seat-mailbox-a0-linux.py
```

At `2026-12-20 06:31:57 UTC`, `bwrap_claude`, `bwrap_codex`, `bwrap_pi` and `bwrap_agy` each reported exit `1`, result `bwrap_unavailable`, and detail `bwrap: setting up uid map: Permission denied`. The script exited `2`. No socket attempt occurred inside the sandbox on that host.

## Reproduce

Stage the Python fixture and the bundled production policy builder from the checkout root with Bun.

```sh
d=$(mktemp -d)
bun build scripts/seat-mailbox-a0-linux.mjs --target=node --outfile "$d/seat-mailbox-a0-linux.mjs"
cp scripts/seat-mailbox-a0.py scripts/seat-mailbox-a0-linux.py "$d/"
printf '%s\n' "$d"
```

Copy those three files together. Run as an ordinary Linux user in that directory. The control needs only the two Python files and Ubuntu package `python3`. The full probe also needs `node` and `bwrap` on `PATH` (Ubuntu packages `nodejs` and `bubblewrap`) and a host that permits unprivileged bubblewrap. The probe resolves both binaries before it clears the child environment.

```sh
python3 -I seat-mailbox-a0-linux.py --control-only
python3 -I seat-mailbox-a0-linux.py
```

The full run checks the controls first. It uses `prepareSeatSandboxWrapper` with the four Linux workspace profiles, a disposable home and a synthetic repository. Only the [A0 fixture client](../../scripts/seat-mailbox-a0.py) runs inside each wrapper. No host CLI, model, Supervisor, credential or extra socket mount participates.

| Endpoint | Linux fixture |
| --- | --- |
| `unix_mailbox` | `$HOME/.repo-harness/mailbox/m.sock` in the synthetic home. The full run checks this against [mailboxServicePaths](../../src/effects/board/mailbox-paths.ts). |
| `unix_runtime` | Private directory under `/var/tmp`, outside the home and workspace. |
| `unix_tmp` | Private directory under `/tmp`, which the default worker profile overlays. |
| `tcp` | Ephemeral port on `127.0.0.1`. |

Exit 0 means every requested client initialized, read the test letter and then received `EMPTY`. Exit 1 means a client reported a socket or reply failure. Exit 2 means a prerequisite, wrapper or probe failed. A `launch` record with `bwrap_unavailable` preserves the diagnostic. Count only `reach` records under `bwrap_<host>` as profile measurements.
