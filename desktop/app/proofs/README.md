# Native terminal proof

Use the macOS debug host, NSH 0.12.0, the pinned hc and jq. Run from
`desktop/`. The normal Desktop entry does not mount this component. Only
the launcher selects the existing terminal. The window cannot start hc.

Start a disposable shell in an isolated core. Keep this shell environment
for all commands below. Do not point it at a user's core.

```bash
root=$(mktemp -d /tmp/rh-terminal.XXXXXX)
export HC_SESSION="rhproof$$" HC_SOCKET="$root/core.sock"
export XDG_STATE_HOME="$root/state" XDG_CONFIG_HOME="$root/config" XDG_RUNTIME_DIR="$root"
unset HC_TERMINAL_ID HC_TERMINAL_SOCKET HC_SCOPE
core=$(hc server start | jq -er .core.id)
address=$(hc run --bg --no-parent /bin/bash --noprofile --norc | jq -er .address)
export RH_TERMINAL_PROOF=$(hc get "$address" | jq -ce --arg socket "$HC_SOCKET" --arg core "$core" \
  '{socket:$socket, core:$core, address, created_ms, observe:false}')
cargo test --manifest-path ext/repo-harness-native/Cargo.toml --locked proof:: -- --include-ignored
nsh run --port 0 app/proofs/TerminalProof.tsx
```

1. Type `echo RH-中文; stty size`. Resize the window. Press Up and Return.
   Compare both results with `hc get "$address"`. Interrupt `sleep 120` with Ctrl+C.
2. Run `printf '%01024d\r' {1..1200}; printf '\nRH-END\n'`.
   Check the last marker and the consumed byte counter past 1 MiB.
3. Run `(sleep 10; echo RH-CLOSED) &`. Quit the window before the output.
   Reopen as an observer with the same identity.

```bash
export RH_TERMINAL_PROOF=$(jq -c '.observe=true' <<<"$RH_TERMINAL_PROOF")
nsh run --port 0 app/proofs/TerminalProof.tsx
```

4. Check the marker and PID. Local resize and keys must leave the PTY unchanged.
   In a separate controlling viewer, change the PTY grid twice while the
   observer host is suspended and output exceeds the credit window. Verify a
   control read still works. Resume the host. Check the last grid, cursor and
   Unicode text. The counter counts bytes after emulator ingestion.
5. Compare device query replies with the observer open and closed. The core
   can answer queries itself. The observer must add no bytes.

Quit the test host. Run `hc server stop` only in the isolated environment
above after all checks. The fixture has no Thread authorization, reconnect,
Windows transport or production entry.

## Local acceptance on macOS arm64

The test used Boki revision `1b83980` as the source for the framed client,
the emulator event filter and the consumption sequence. It ran the RH
AppKit development host with a dedicated Unix socket and Bash PTY.

| Check | Observed result |
| --- | --- |
| Keyboard | The PTY echoed English and Chinese. Up recalled a command. Ctrl+C interrupted sleep. |
| Resize | Both stty and hc reported 123×35 then 139×37 (columns × rows). |
| Credit | The native counter reached 1,128,012 bytes and the window showed the last Unicode marker. |
| Reopen | The same Bash PID (10094) survived window close and host exit. Both intervening markers appeared in the reopened window. |
| Read only | Keys and local resize left the controlled PTY unchanged. XTVERSION, DSR and DA1 response bytes matched a run without the observer. |
| Slow viewer | With the host suspended, the controller wrote over 900 KB and resized to 104×28 then 96×32. Control reads succeeded. On resume the emulator reported 96×32 and the window contained the positioned Unicode and cursor markers. |
| Disconnect | The window cleared the marker and reported Disconnected. The socket stayed absent. |
| Identity | The live Rust test refused a different core ID and a different creation timestamp. |

The input test used committed text and key events. It did not test an IME
candidate window. Suspending the whole host tests recovery under backpressure.
It does not measure the timing of individual CREDIT frames.

## Shared client verification

The shared version uses both Apache-2.0 crates from
[herdr-rs](https://github.com/aimpact-inc/herdr-rs/tree/cbd475e71a325f7b8a92f76a882ad785ee0068fb).
One host runtime serves all views. Keep the product's version floor and
target selection here. See the shared NOTICE for source attribution.

The macOS run consumed 1,128,113 bytes, displayed the final Chinese marker
and resized from 123×35 to 143×40. The same shell PID survived host exit.
The observer recovered at 91×24 after two changes while suspended. Input did
not change the observed shell. Core shutdown cleared the view.

With no controller the core reverted to 200×120. The short observer viewport
did not expose the marker near the top until a controller resized the grid.
Preserve the authoritative grid. Verify viewport navigation separately before
shipping an observer in the product. A short parked viewer only covers a
handoff within a running process.
