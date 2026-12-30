# repo-harness 0.46.0 release preparation

## Release scope

The previous release is `v0.45.0` at `d8fd32eb236a9ad6c5336e76b660cf2605264400`. The owner asked for this release on 2026-12-30, so that an installed rh has the whiteboard rules.

- A project can keep a whiteboard (#4620). `rh docs show whiteboard` prints the rules.
- Direct Development is the default way to work (#4605).
- A review publishes one acceptance record. The separate claim comment is gone (#4605).
- Busy Claude Code and Pi seats get a mail hint after a tool batch (#4615, #4616). The owner approved the exact `PostToolBatch` entry for `~/.claude/settings.json` on 2026-12-30.
- `rh state`, `repo-harness-hook state-snapshot` and the `interfaces/` directory of the package are gone (#4652). The owner confirmed this for 0.46.0 on 2026-12-31.
- `rh mcp`, its plugin and the Operator and Desktop MCP panel are gone (#4646). `rh mail mcp` stays.
- Colab, Obsidian, `rh strategy` and three skills are gone (#4643). The owner confirmed on 2026-12-30 that the Obsidian skills can go.
- Three seat-only hooks exit early in other sessions (#4637). The owner accepted the POSIX and Windows forms at `4725d343` for this release on 2026-12-30.
- The environment chat masks credentials in headers, flags, nested commands, JSON text, argument lists and configuration files (#4627, #4648, #4650). Version 0.45.0 shows many of these forms.
- The archctx and archctx-contracts pins move to 0.22.0 (#4559).
- Desktop has new map, chat and conversation views (#4553, #4555, #4557, #4558, #4561, #4617, #4618, #4634, #4639, #4640) and its own CLI and Bun (#4542). The npm package does not contain the Desktop app.
- Shadow Advisory (#4602) came and went between the two releases. No release contains it.

See the [changelog](../../docs/CHANGELOG.md) for the full scope.

## Why a minor version

It adds commands, a document and a hook. Four contracts break: an older pair of review comments no longer accepts an open pull request, the retired plugins, skills and `rh strategy` are gone, `rh mcp` is gone, and `rh state` is gone.

## Upgrade

1. Update from 0.38.0 or later with `rh update --version 0.46.0`. An older host follows the bridge instructions through 0.40.2 first.
2. On 0.44.1, preview `rh upgrade --registered` before the update if a repository still has files from releases before 0.38.0. Version 0.45.0 removed that cleanup.
3. Publish again the review of each open pull request that was accepted with the older two comments.
4. The update removes the unchanged copies of the retired skills. It keeps an edited copy and names its path. Delete that copy if you do not need it.
5. If you registered the `rh mcp` server by hand, remove the `repo-harness` server from `~/.claude.json` and `~/.codex/config.toml`. The update does not change that entry.
6. Change a script that calls `rh state` to `rh status --json` or `rh doctor --json`. The old command fails and names no replacement.
7. In Codex, run `/hooks` and trust the changed `UserPromptSubmit.inbox` command.
8. Check `rh --version`, `rh doctor` and `rh setup check`. Restart open Claude Code sessions, so that they load the new hook.

## Acceptance environment

The PR records the frozen head, `Required / CI` and both rehearsal runs. The rehearsal lane is `release-rehearsal` of `probe.yml` on `ubuntu-latest` and `macos-15-intel`. Both runs must print `TARBALL SERVED repo-harness 0.46.0` and `[rehearsal] OK: 0.45.0 -> 0.46.0`.

- `bun scripts/check-released-managed-values.ts` and `bun scripts/check-changelog-released-sections.ts --base origin/main` must pass on the head.
- The consumer architecture smoke is the case in `tests/hook-runtime.test.ts` that expects one architecture line for a registry consumer without code facts or a projection manifest (#850).

## Risks and limits

- The rehearsal starts from 0.45.0. The owner's host has 0.44.1, so its update also applies the changes of 0.45.0.
- No skill evaluation is recorded for this release. The evidence is unavailable.
- The trial of the whiteboard (#4619) used simulated files. It did not show that the whiteboard saves owner time.
- The environment chat does not mask a credential in a request body or a JSON key such as `{"token":"..."}` (#4627). Keep credentials out of hook commands.
- The Windows forms of the three changed hooks (#4637) did not run in a real `cmd.exe` or PowerShell. An empty `REPO_HARNESS_SEAT` can skip the seat tool check in CMD.
- The hook adoption of #4637 also accepts a hand-made mix of the new check and an old marker, without an install record. It is a P2 for a later release.
- The mail hint on Antigravity was measured but not changed.

## Owner steps

Follow [Owner Release GO](../../docs/reference-configs/release-deploy.md#owner-release-go).

## Rollback

Before publication, revert the release PR. After publication, keep the tag and issue a corrective patch.
