# A0 Linux mailbox reach

The [A0 matrix](seat-mailbox-a0.md) Linux row remains open for Claude, Codex, Pi and agy. Both unwrapped control runs passed on Ubuntu 24.04. The host refused to start an unprivileged `bwrap` sandbox before any socket test ran inside it.

## Host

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

At `2026-12-20 06:31:57 UTC`, `bwrap_claude`, `bwrap_codex`, `bwrap_pi` and `bwrap_agy` each reported exit `1`, result `bwrap_unavailable`, and detail `bwrap: setting up uid map: Permission denied`. The script exited `2`. No socket attempt occurred inside the sandbox, so those matrix cells stay open for a machine that permits unprivileged bubblewrap.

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
