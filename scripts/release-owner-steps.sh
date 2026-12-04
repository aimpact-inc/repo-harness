#!/usr/bin/env bash
set -euo pipefail

# The release steps (#2006, #2641, #3821, #3826). The life cycle stops at the merged release PR. `plan` runs read-only
# preflight, prints the command list, and then triggers `arch projection publish once` when the release commit carries
# an ArchContext model; `notes`, `guard`, `wait` and `check` only read git, npm and GitHub; `run` prints the bound plan,
# asks for one owner confirmation first, and then executes steps 1-6 (including the projection flush) from the release worktree.

CALLER_DIR="$(pwd -P)"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REMOTE="${RELEASE_REMOTE:-origin}"
NPM_RELEASE_REGISTRY="${NPM_RELEASE_REGISTRY:-https://registry.npmjs.org/}"
CONSOLE_DIR="packages/operator-web"

# Save caller npm config variables before isolating public registry reads so `run` can restore the owner's npm auth
# environment exclusively for `npm publish --auth-type=web`.
ORIG_NPM_USERCONFIG_SET="${npm_config_userconfig+1}"
ORIG_NPM_USERCONFIG="${npm_config_userconfig-}"
ORIG_NPM_GLOBALCONFIG_SET="${npm_config_globalconfig+1}"
ORIG_NPM_GLOBALCONFIG="${npm_config_globalconfig-}"
ORIG_NPM_CACHE_SET="${npm_config_cache+1}"
ORIG_NPM_CACHE="${npm_config_cache-}"
ORIG_NPM_LOGS_DIR_SET="${npm_config_logs_dir+1}"
ORIG_NPM_LOGS_DIR="${npm_config_logs_dir-}"

# npm view, pack and install read config and write a cache and logs. Public registry reads need no auth, so npm
# gets empty scratch config files and never reads the owner's npmrc or writes under the owner HOME.
NPM_SCRATCH="$(mktemp -d)"
trap 'rm -rf "$NPM_SCRATCH"' EXIT
# npm refuses one file as both the user and the global config, so each gets its own.
: >"$NPM_SCRATCH/user-npmrc"
: >"$NPM_SCRATCH/global-npmrc"
export npm_config_userconfig="$NPM_SCRATCH/user-npmrc" npm_config_globalconfig="$NPM_SCRATCH/global-npmrc"
export npm_config_cache="$NPM_SCRATCH/cache" npm_config_logs_dir="$NPM_SCRATCH/logs"

usage() {
  echo "usage: $0 plan <version> | run <version> | notes <version> [<sha>] | guard <version> <sha> | wait <package> <version> | check published <version> | check tagged <version> <sha>" >&2
  exit 2
}

fail() {
  echo "[release-owner] ERROR: $*" >&2
  exit 1
}

json_field() {
  bun -e 'const value = JSON.parse(await Bun.stdin.text()); console.log(process.argv[1].split(".").reduce((v, k) => v?.[k], value) ?? "")' "$1"
}

changelog_section() {
  local version="$1" sha="$2" with_heading="${3:-0}" normalize="${4:-0}"
  git cat-file -e "$sha:docs/CHANGELOG.md" 2>/dev/null || return 0
  # awk reads to the end: an early exit would end git show with SIGPIPE, which pipefail reports as a failure.
  git show "$sha:docs/CHANGELOG.md" | awk -v heading="## [${version}]" -v with_heading="$with_heading" -v normalize="$normalize" '
    {
      if (normalize == 1) sub(/\r$/, "")
      if (index($0, heading) == 1) {
        found = 1
        if (with_heading == 1) lines[++n] = $0
        next
      }
      if (/^## \[/) found = 0
      if (found) lines[++n] = $0
    }
    END {
      if (normalize == 1) {
        while (n > 0 && lines[n] == "") n--
      }
      for (i = 1; i <= n; i++) print lines[i]
    }
  '
}

has_release_notes() {
  local version="$1" sha="$2"
  [[ -n "$(changelog_section "$version" "$sha" 1 1)" ]]
}

manifest_version_at() {
  local sha="$1" file="$2"
  git cat-file -e "$sha:$file" 2>/dev/null || return 0
  git show "$sha:$file" | json_field version
}

both_manifests_at_version() {
  local version="$1" sha="$2"
  [[ "$(manifest_version_at "$sha" package.json)" == "$version" \
    && "$(manifest_version_at "$sha" "$CONSOLE_DIR/package.json")" == "$version" ]]
}

commit_changes_version_checklist() {
  local version="$1" sha="$2" suffix="-repo-harness-${version}.md" path
  if git rev-parse -q --verify "$sha^1" >/dev/null; then
    while IFS= read -r path; do
      [[ "$path" == deploy/release-checklists/*"$suffix" ]] && return 0
    done < <(git diff --no-renames --name-only --diff-filter=AM "$sha^1" "$sha" -- deploy/release-checklists)
  else
    while IFS= read -r path; do
      [[ "$path" == deploy/release-checklists/*"$suffix" ]] && return 0
    done < <(git ls-tree -r --name-only "$sha" -- deploy/release-checklists)
  fi
  return 1
}

# A release commit either bumps at least one package manifest to the version, amends that
# version's own ## [<version>] changelog section, or updates that version's own checklist file.
commit_changes_release_surface() {
  local version="$1" sha="$2" cur prev
  git rev-parse -q --verify "$sha^1" >/dev/null || return 0
  both_manifests_at_version "$version" "$sha^1" || return 0
  cur="$(changelog_section "$version" "$sha" 1 1)"
  if [[ -n "$cur" ]]; then
    prev="$(changelog_section "$version" "$sha^1" 1 1)"
    [[ "$cur" != "$prev" ]] && return 0
  fi
  commit_changes_version_checklist "$version" "$sha"
}

# The local remote ref must equal the live remote: a stale ref would bind checks to an old main.
verify_remote_main_fresh() {
  local live local_ref
  live="$(git ls-remote "$REMOTE" refs/heads/main | cut -f1)" || fail "git ls-remote $REMOTE refs/heads/main failed."
  local_ref="$(git rev-parse -q --verify "refs/remotes/$REMOTE/main" || true)"
  [[ -n "$live" ]] || fail "git ls-remote $REMOTE refs/heads/main returned no commit."
  [[ "$live" == "$local_ref" ]] || fail "$REMOTE/main is $local_ref, the remote is $live. Run git fetch $REMOTE first."
}

# The release commit is the newest first-parent commit on the remote main that touches the
# version's manifests, ## [<version>] section, or -repo-harness-<version>.md checklist while
# holding the version in both package manifests.
release_commit() {
  local version="$1" sha fallback_sha candidate
  verify_remote_main_fresh
  sha=""
  fallback_sha=""
  for candidate in $(git log "$REMOTE/main" --first-parent --format=%H -- package.json "$CONSOLE_DIR/package.json" docs/CHANGELOG.md deploy/release-checklists); do
    both_manifests_at_version "$version" "$candidate" || continue
    commit_changes_release_surface "$version" "$candidate" || continue
    if has_release_notes "$version" "$candidate"; then
      sha="$candidate"
      break
    fi
    [[ -n "$fallback_sha" ]] || fallback_sha="$candidate"
  done
  sha="${sha:-$fallback_sha}"
  [[ -n "$sha" ]] || fail "no first-parent commit on $REMOTE/main sets package.json and $CONSOLE_DIR/package.json to version ${version}."
  echo "$sha"
}

# The CHANGELOG section of the version at the release commit, without its heading.
release_notes() {
  local version="$1" sha="$2" notes
  notes="$(changelog_section "$version" "$sha" 0 1)"
  [[ -n "${notes//[[:space:]]/}" ]] || fail "docs/CHANGELOG.md at $sha has no [${version}] section."
  printf '%s\n' "$notes"
}

package_names() {
  local sha="$1"
  git show "$sha:$CONSOLE_DIR/package.json" | json_field name
  git show "$sha:package.json" | json_field name
}

require_unpublished() {
  local spec="$1" stderr
  stderr="$(mktemp)"
  if npm view "$spec" version --json --registry "$NPM_RELEASE_REGISTRY" >/dev/null 2>"$stderr"; then
    rm -f "$stderr"
    fail "$spec is already on npm. Read it back with: bash scripts/release-owner-steps.sh check published ${spec##*@}"
  fi
  if ! grep -Eq 'E404|404 Not Found|No match found|not in this registry' "$stderr"; then
    cat "$stderr" >&2
    rm -f "$stderr"
    fail "unable to prove $spec is unpublished."
  fi
  rm -f "$stderr"
}

release_worktree() {
  echo "/tmp/repo-harness-wt-release-$1"
}

is_published_on_npm() {
  local spec="$1" version="$2"
  [[ "$(npm view "$spec" version --registry "$NPM_RELEASE_REGISTRY" 2>/dev/null || true)" == "$version" ]]
}

# Run right before each npm publish: the checkout must be the approved release commit, unchanged.
# Before either package is on npm, refuse a saved <sha> that was superseded by a newer same-version amendment.
guard() {
  local version="$1" sha="$2" expected console_name core_name latest_sha
  expected="$(cd "$(release_worktree "$version")" 2>/dev/null && pwd -P)" || fail "$(release_worktree "$version") does not exist."
  # The publish that follows runs in the caller's directory, so the guard checks that directory and this script's checkout.
  [[ "$CALLER_DIR" == "$expected" && "$(pwd -P)" == "$expected" ]] || fail "the checkout is $CALLER_DIR, not $expected."
  checkout_is_release "$version" "$sha"
  { read -r console_name; read -r core_name; } < <(package_names "$sha")
  if [[ "${RELEASE_CONSOLE_PUBLISHED:-}" != "$version" ]] && ! is_published_on_npm "${console_name}@${version}" "$version" && ! is_published_on_npm "${core_name}@${version}" "$version"; then
    verify_remote_main_fresh
    latest_sha="$(release_commit "$version")"
    [[ "$latest_sha" == "$sha" ]] || fail "saved release commit $sha is superseded by $latest_sha on $REMOTE/main; regenerate the plan with: bash scripts/release-owner-steps.sh plan ${version}"
  fi
  echo "[release-owner] OK: guard. $expected is the release commit $sha at ${version}."
}

# The publish runs from this checkout, so it must be the release commit, unchanged, at the version.
checkout_is_release() {
  local version="$1" sha="$2" head status file got
  head="$(git rev-parse HEAD)" || fail "git rev-parse HEAD failed."
  [[ "$head" == "$sha" ]] || fail "HEAD is $head, not the release commit $sha."
  # No optional locks: git status must not refresh the index of the release checkout.
  status="$(GIT_OPTIONAL_LOCKS=0 git status --porcelain)" || fail "git status failed."
  [[ -z "$status" ]] || fail "the checkout has changes; publish only the release commit."
  for file in package.json "$CONSOLE_DIR/package.json"; do
    got="$(json_field version < "$file")"
    [[ "$got" == "$version" ]] || fail "$file has version $got, not ${version}."
  done
}

# npm shows a package some minutes after its publish. Poll `npm view` until it shows the version. A wait that ends
# without it fails with the package name; run the same step again later, never publish again.
wait_for_npm() {
  local name="$1" version="$2" interval="${RELEASE_WAIT_INTERVAL:-10}" polls="${RELEASE_WAIT_POLLS:-90}" i
  # Poll at 0 s and after each sleep: the last poll runs at polls * interval.
  for ((i = 0; i <= polls; i++)); do
    if [[ "$(npm view "${name}@${version}" version --registry "$NPM_RELEASE_REGISTRY" 2>/dev/null || true)" == "$version" ]]; then
      echo "[release-owner] OK: npm shows ${name}@${version}."
      return 0
    fi
    ((i == polls)) || sleep "$interval"
  done
  fail "npm does not show ${name}@${version} after $((polls * interval)) s. Run this step again later; do not publish again."
}

remote_tag_refs() {
  local version="$1" refs
  refs="$(git ls-remote --tags "$REMOTE" "refs/tags/v${version}" "refs/tags/v${version}^{}")" || fail "git ls-remote --tags $REMOTE failed."
  printf '%s' "$refs"
}

# An annotated tag has a peeled ^{} line, which names the commit; a lightweight tag names the commit itself.
peeled_tag_commit() {
  awk '/\^\{\}$/ { peeled = $1 } { direct = $1 } END { print peeled ? peeled : direct }' <<<"$1"
}

repository_slug() {
  gh repo view --json nameWithOwner --jq .nameWithOwner || fail "gh repo view failed."
}

# The release commit of the version, with its CHANGELOG section, both packages unpublished and no tag. Prints the commit.
preflight() {
  local version="$1" sha console_name core_name remote_tag local_tag
  sha="$(release_commit "$version")"
  # guard, notes and the readbacks run from the release commit's own checkout.
  git cat-file -e "$sha:scripts/release-owner-steps.sh" 2>/dev/null || fail "the release commit $sha has no scripts/release-owner-steps.sh; release a commit that has it."
  release_notes "$version" "$sha" >/dev/null
  { read -r console_name; read -r core_name; } < <(package_names "$sha")
  [[ -n "$console_name" && -n "$core_name" ]] || fail "the package manifests at $sha name no package."
  require_unpublished "${console_name}@${version}"
  require_unpublished "${core_name}@${version}"
  remote_tag="$(remote_tag_refs "$version")"
  [[ -z "$remote_tag" ]] || fail "tag v${version} already exists on $REMOTE."
  # Worktrees share tags: a local tag would stop the tag step after both packages are on npm.
  # rev-parse --verify exits 1 for a missing ref; any other failure proves nothing.
  local_tag=0
  git rev-parse -q --verify "refs/tags/v${version}" >/dev/null || local_tag=$?
  [[ "$local_tag" != 0 ]] || fail "tag v${version} already exists in this repository."
  [[ "$local_tag" == 1 ]] || fail "git rev-parse of tag v${version} failed."
  echo "$sha"
}

resolve_release_writer_state_dir() {
  if [[ -n "${ARCHCONTEXT_STATE_DIR:-}" ]]; then
    [[ "${ARCHCONTEXT_STATE_DIR}" == /* ]] || fail "ARCHCONTEXT_STATE_DIR must be an explicit absolute path: ${ARCHCONTEXT_STATE_DIR}"
    printf '%s' "${ARCHCONTEXT_STATE_DIR}"
    return 0
  fi
  local base="${XDG_STATE_HOME:-}"
  if [[ -z "$base" ]]; then
    [[ -n "${HOME:-}" ]] || fail "HOME or ARCHCONTEXT_STATE_DIR must be set to locate the projection writer state directory."
    base="${HOME}/.local/state"
  fi
  [[ "$base" == /* ]] || fail "XDG_STATE_HOME must be an absolute path: ${base}"
  printf '%s/repo-harness/archcontext-writer' "$base"
}

run_writer_status() {
  local state_dir="$1" out_file="$2"
  shift 2
  ARCHCONTEXT_STATE_DIR="$state_dir" "$@" arch projection publish status >"$out_file" 2>/dev/null
}

check_status_partial_for_base() {
  local cli_root="$1" status_file="$2" expected_sha="$3"
  bun -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { pathToFileURL } = require("node:url");
    const cliRoot = process.argv[1];
    const { statusShowsAppliedPartialForBase } = await import(
      pathToFileURL(path.join(cliRoot, "src/core/architecture/projection.ts")).href
    );
    const statusStdout = fs.readFileSync(process.argv[2], "utf8");
    console.log(statusShowsAppliedPartialForBase(statusStdout, process.argv[3]) ? "true" : "false");
  ' "$cli_root" "$status_file" "$expected_sha"
}

inspect_publish_once_result() {
  local exit_status="$1" stdout_file="$2" stderr_file="$3" expected_sha="$4" status_exit="$5" status_file="$6" state_dir="$7" cli_root="$8" repo_root="${9:-$8}"
  bun -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { pathToFileURL } = require("node:url");
    const cliRoot = process.argv[8];
    const repoRoot = process.argv[9];
    const { inspectReleaseProjectionPublish } = await import(
      pathToFileURL(path.join(cliRoot, "src/effects/architecture/projection-writer.ts")).href
    );
    const result = await inspectReleaseProjectionPublish({
      exitCode: Number(process.argv[1]),
      stdout: fs.readFileSync(process.argv[2], "utf8"),
      stderr: fs.readFileSync(process.argv[3], "utf8"),
      expectedBaseSha: process.argv[4],
      preStatusExitCode: Number(process.argv[5]),
      preStatusStdout: fs.readFileSync(process.argv[6], "utf8"),
      stateDir: process.argv[7],
      cliRoot,
      repoRoot,
    });
    console.log(JSON.stringify(result));
  ' "$exit_status" "$stdout_file" "$stderr_file" "$expected_sha" "$status_exit" "$status_file" "$state_dir" "$cli_root" "$repo_root"
}

recover_writer_codegraph() {
  local state_dir="$1" status_file="$2" expected_sha="$3" cli_root="$4" rec_json initialized wt_path
  rec_json="$(
    ARCHCONTEXT_STATE_DIR="$state_dir" bun -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const { pathToFileURL } = require("node:url");
      const cliRoot = process.argv[4];
      const { recoverReleaseProjectionCodeGraph } = await import(
        pathToFileURL(path.join(cliRoot, "src/effects/architecture/projection-writer.ts")).href
      );
      const result = recoverReleaseProjectionCodeGraph({
        stateDir: process.argv[1],
        statusStdout: fs.readFileSync(process.argv[2], "utf8"),
        expectedBaseSha: process.argv[3],
        consumerRoot: cliRoot,
        env: process.env,
      });
      console.log(JSON.stringify(result));
    ' "$state_dir" "$status_file" "$expected_sha" "$cli_root"
  )" || return $?
  initialized="$(json_field initializedCodeGraph <<<"$rec_json")"
  if [[ "$initialized" == "true" ]]; then
    wt_path="$(json_field worktreePath <<<"$rec_json")"
    echo "[release-owner] step: initialize CodeGraph in writer worktree ${wt_path}" >&2
  fi
  printf '%s\n' "$rec_json"
}

read_git_archctx_pin() {
  local commit_sha="$1"
  git show "${commit_sha}:package.json" | bun -e '
    const stdin = await Bun.stdin.text();
    let pkg;
    try {
      pkg = JSON.parse(stdin);
    } catch {
      process.exit(2);
    }
    const val = pkg && typeof pkg === "object" && pkg.dependencies && typeof pkg.dependencies.archctx === "string"
      ? pkg.dependencies.archctx.trim()
      : "";
    if (!val) process.exit(3);
    process.stdout.write(val);
  '
}

check_checkout_archctx_pin() {
  local cli_root="$1" required_pin="${2:-}"
  bun -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cliRoot = process.argv[1];
    const requiredPin = (process.argv[2] ?? "").trim() || null;
    const pkgPath = path.join(cliRoot, "package.json");
    let pinned = null;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg && typeof pkg === "object" && pkg.dependencies && typeof pkg.dependencies.archctx === "string") {
        const trimmed = pkg.dependencies.archctx.trim();
        if (trimmed.length > 0) pinned = trimmed;
      }
    } catch {}
    const archctxDir = path.join(cliRoot, "node_modules", "archctx");
    const archctxPkgPath = path.join(archctxDir, "package.json");
    const dirExists = fs.existsSync(archctxDir);
    let installed = null;
    let installedReadable = false;
    if (fs.existsSync(archctxPkgPath)) {
      try {
        const installedPkg = JSON.parse(fs.readFileSync(archctxPkgPath, "utf8"));
        if (installedPkg && typeof installedPkg === "object" && typeof installedPkg.version === "string") {
          installed = installedPkg.version.trim();
          installedReadable = installed.length > 0;
        }
      } catch {}
    }
    const missing = !dirExists || pinned === null || !installedReadable;
    const stale = pinned !== null && installedReadable && installed !== pinned;
    const pinMismatch = requiredPin !== null && pinned !== null && pinned !== requiredPin;
    console.log(JSON.stringify({
      pinned: pinned ?? "",
      required: requiredPin ?? "",
      installed: installed ?? "",
      missing,
      stale,
      pinMismatch,
      ok: !missing && !stale && !pinMismatch,
    }));
  ' "$cli_root" "$required_pin"
}

verify_release_projection_target() {
  local cli_root="$1" repo_root="$2" remote_name="$3" writer_repo_root="${4:-$2}" state_dir="${5:-}"
  bun -e '
    const path = require("node:path");
    const { pathToFileURL } = require("node:url");
    const [cliRoot, repoRoot, remoteName, writerRepoRoot, stateDir] = process.argv.slice(1);
    const { assertReleaseProjectionTargetMatches } = await import(
      pathToFileURL(path.join(cliRoot, "src/effects/architecture/projection-writer.ts")).href
    );
    assertReleaseProjectionTargetMatches(repoRoot, remoteName, writerRepoRoot, stateDir || undefined);
  ' "$cli_root" "$repo_root" "$remote_name" "$writer_repo_root" "$state_dir"
}

publish_release_projection() {
  local sha="$1" cli_root="${2:-$ROOT}" install_flag="${3:-}" flush_base_sha flush_base_pin="" state_dir out_file err_file pre_status_file cg_status_file inspection rec_json
  local pin_status pin_ok pin_stale pin_mismatch pin_expected pin_installed exec_repo_root
  local status=0 pre_status_exit=0 cg_status_exit=0 recovery_attempted=0 partial_for_base="false" complete needs_cg result base_sha summary
  local -a cli_cmd

  [[ -z "$install_flag" || "$install_flag" == "--allow-install" ]] || fail "unexpected install flag for publish_release_projection: $install_flag"
  flush_base_sha="$(git rev-parse --verify "${REMOTE}/main^{commit}")" || fail "unable to resolve ${REMOTE}/main commit."
  git merge-base --is-ancestor "$sha" "$flush_base_sha" 2>/dev/null || fail "release commit $sha is not an ancestor of ${REMOTE}/main ($flush_base_sha)."
  git cat-file -e "$flush_base_sha:.archcontext/manifest.yaml" 2>/dev/null || return 0
  if git cat-file -e "${flush_base_sha}:package.json" 2>/dev/null; then
    flush_base_pin="$(read_git_archctx_pin "$flush_base_sha")" || fail "pinned dependencies.archctx is missing or invalid in ${REMOTE}/main:${flush_base_sha}:package.json; refusing unpinned provider execution."
  fi

  state_dir="$(resolve_release_writer_state_dir)"
  mkdir -p "$state_dir"

  if [[ -f "$cli_root/src/cli/index.ts" ]]; then
    pin_status="$(check_checkout_archctx_pin "$cli_root" "$flush_base_pin")"
    pin_ok="$(json_field ok <<<"$pin_status")"
    pin_mismatch="$(json_field pinMismatch <<<"$pin_status")"
    pin_expected="$(json_field pinned <<<"$pin_status")"
    if [[ "$pin_ok" != "true" && -n "$pin_expected" && "$pin_mismatch" != "true" && "$install_flag" == "--allow-install" && -f "$cli_root/bun.lock" ]]; then
      echo "[release-owner] step: bun install --frozen-lockfile in $cli_root" >&2
      (cd "$cli_root" && bun install --frozen-lockfile) >&2 || fail "bun install --frozen-lockfile failed in $cli_root."
      pin_status="$(check_checkout_archctx_pin "$cli_root" "$flush_base_pin")"
      pin_ok="$(json_field ok <<<"$pin_status")"
      pin_mismatch="$(json_field pinMismatch <<<"$pin_status")"
      pin_expected="$(json_field pinned <<<"$pin_status")"
    fi
    if [[ "$pin_ok" != "true" ]]; then
      pin_stale="$(json_field stale <<<"$pin_status")"
      pin_installed="$(json_field installed <<<"$pin_status")"
      if [[ -z "$pin_expected" ]]; then
        fail "pinned dependencies.archctx is missing or invalid in $cli_root/package.json; refusing unpinned provider execution."
      elif [[ "$pin_mismatch" == "true" ]]; then
        fail "checkout archctx pin (${pin_expected}) in $cli_root/package.json does not match ${REMOTE}/main (${flush_base_sha}) pin (${flush_base_pin}); update checkout before releasing."
      elif [[ ! -e "$cli_root/node_modules/archctx" ]]; then
        fail "pinned archctx is missing at $cli_root/node_modules/archctx; refusing global rh fallback in a source checkout. Run bun install --frozen-lockfile in $cli_root."
      elif [[ "$pin_stale" == "true" ]]; then
        fail "installed archctx (${pin_installed:-missing}) at $cli_root/node_modules/archctx does not match pinned archctx (${pin_expected}) in $cli_root/package.json; refusing stale provider fallback. Run bun install --frozen-lockfile in $cli_root."
      else
        fail "pinned archctx (${pin_expected}) package metadata is invalid or missing at $cli_root/node_modules/archctx/package.json; refusing stale provider fallback. Run bun install --frozen-lockfile in $cli_root."
      fi
    fi
    cli_cmd=(bun "$cli_root/src/cli/index.ts")
  elif command -v rh >/dev/null 2>&1; then
    cli_cmd=(rh)
  else
    fail "neither a repo-harness source checkout at $cli_root nor rh on PATH is available to run arch projection publish once."
  fi

  [[ -f "$cli_root/src/effects/architecture/archctx-provider.ts" && -f "$cli_root/src/effects/architecture/projection-config.ts" && -f "$cli_root/src/effects/architecture/projection-writer.ts" && -f "$cli_root/src/core/architecture/projection.ts" ]] || fail "guarded CodeGraph initializer modules are missing under $cli_root (requires src/effects/architecture/archctx-provider.ts, src/effects/architecture/projection-config.ts, src/effects/architecture/projection-writer.ts, and src/core/architecture/projection.ts); refusing unguarded codegraph retry."
  exec_repo_root="$(pwd -P)"
  verify_release_projection_target "$cli_root" "$ROOT" "$REMOTE" "$exec_repo_root" "$state_dir" || fail "projection writer push target verification failed."

  out_file="$NPM_SCRATCH/publish-once.out"
  err_file="$NPM_SCRATCH/publish-once.err"
  pre_status_file="$NPM_SCRATCH/publish-pre-status.out"
  cg_status_file="$NPM_SCRATCH/publish-status.out"

  pre_status_exit=0
  run_writer_status "$state_dir" "$pre_status_file" "${cli_cmd[@]}" || pre_status_exit=$?
  if [[ "$pre_status_exit" -eq 0 ]]; then
    partial_for_base="$(check_status_partial_for_base "$cli_root" "$pre_status_file" "$flush_base_sha")" || fail "failed to inspect projection publish status for ${flush_base_sha}."
  fi
  if [[ "$partial_for_base" == "true" ]]; then
    rec_json="$(recover_writer_codegraph "$state_dir" "$pre_status_file" "$flush_base_sha" "$cli_root")" || fail "CodeGraph partial-apply recovery failed before publish once for ${flush_base_sha}."
    if [[ "$(json_field recovered <<<"$rec_json")" == "true" ]]; then
      recovery_attempted=1
      pre_status_exit=0
      run_writer_status "$state_dir" "$pre_status_file" "${cli_cmd[@]}" || pre_status_exit=$?
    fi
  fi

  status=0
  ARCHCONTEXT_STATE_DIR="$state_dir" "${cli_cmd[@]}" arch projection publish once --base-sha "$flush_base_sha" >"$out_file" 2>"$err_file" || status=$?
  cat "$err_file" >&2
  inspection="$(inspect_publish_once_result "$status" "$out_file" "$err_file" "$flush_base_sha" "$pre_status_exit" "$pre_status_file" "$state_dir" "$cli_root" "$exec_repo_root")"
  needs_cg="$(json_field needsCodegraph <<<"$inspection")"

  if [[ "$needs_cg" == "true" && "$recovery_attempted" -eq 0 ]]; then
    cg_status_exit=0
    run_writer_status "$state_dir" "$cg_status_file" "${cli_cmd[@]}" || cg_status_exit=$?
    if [[ "$cg_status_exit" -eq 0 ]]; then
      rec_json="$(recover_writer_codegraph "$state_dir" "$cg_status_file" "$flush_base_sha" "$cli_root")" || fail "CodeGraph recovery failed for ${flush_base_sha}."
      if [[ "$(json_field recovered <<<"$rec_json")" == "true" ]]; then
        recovery_attempted=1
        pre_status_exit=0
        run_writer_status "$state_dir" "$pre_status_file" "${cli_cmd[@]}" || pre_status_exit=$?
        status=0
        ARCHCONTEXT_STATE_DIR="$state_dir" "${cli_cmd[@]}" arch projection publish once --base-sha "$flush_base_sha" >"$out_file" 2>"$err_file" || status=$?
        cat "$err_file" >&2
        inspection="$(inspect_publish_once_result "$status" "$out_file" "$err_file" "$flush_base_sha" "$pre_status_exit" "$pre_status_file" "$state_dir" "$cli_root" "$exec_repo_root")"
      fi
    fi
  fi

  complete="$(json_field complete <<<"$inspection")"
  result="$(json_field result <<<"$inspection")"
  base_sha="$(json_field baseSha <<<"$inspection")"
  summary="$(json_field summary <<<"$inspection")"

  if [[ "$complete" != "true" ]]; then
    fail "arch projection publish once did not complete cleanly for release commit $sha (main tip $flush_base_sha): ${summary:-unknown}."
  fi
  echo "[release-owner] OK: projection publish once ($result) for main tip ${base_sha:-$flush_base_sha} (containing release ${sha})." >&2
}

plan_prepare() {
  local version="$1" sha slug repository_id console_name core_name upgrade worktree
  sha="$(preflight "$version")"
  { read -r console_name; read -r core_name; } < <(package_names "$sha")
  slug="$(repository_slug)"
  repository_id="$(gh api "repos/$slug" --jq .id)" || fail "gh api repos/$slug failed."
  upgrade="$(release_notes "$version" "$sha" | awk '/^### Upgrade/ { found = 1; next } /^### / { found = 0 } found { print }')"
  worktree="$(release_worktree "$version")"
  PLAN_SHA="$sha"
  PLAN_CONSOLE_NAME="$console_name"
  PLAN_CORE_NAME="$core_name"
  PLAN_SLUG="$slug"
  PLAN_REPOSITORY_ID="$repository_id"
  PLAN_UPGRADE="$upgrade"
  PLAN_WORKTREE="$worktree"
}

print_plan() {
  local version="$1"
  local mode="${2:-go}"
  local sha="$PLAN_SHA"
  local console_name="$PLAN_CONSOLE_NAME"
  local core_name="$PLAN_CORE_NAME"
  local slug="$PLAN_SLUG"
  local repository_id="$PLAN_REPOSITORY_ID"
  local upgrade="$PLAN_UPGRADE"
  local worktree="$PLAN_WORKTREE"
  local heading

  case "$mode" in
    go) heading="Release GO: ${core_name} ${version} at ${sha}" ;;
    pending) heading="Release preview (pending owner confirmation and gates): ${core_name} ${version} at ${sha}" ;;
    *) fail "unexpected print_plan mode: $mode" ;;
  esac

  cat <<EOF
${heading}

Owner steps. Run them in order. At the first failure, stop and report it; do not publish again.
Keep this list and mark a step when its command exits 0. A marked step is done and never runs again. An unmarked step is unknown in a continued run. plan refuses once a package is on npm or the tag exists, so a continued run uses this list, not a new plan.
Settle npm first: a continued run first runs bash scripts/release-owner-steps.sh wait <package> <version> for each package whose publish step has no mark, and only then reads the states of steps 1 and 2. In this settle, a wait that ends without the version means the package is not published: its publish step runs, and this is not the stop at the first failure.
A step whose result shows it is done (npm shows the version, the tag is at ${sha}, the GitHub Release exists) is skipped. A wait inside step 3 follows publishes that exited 0: when it fails, run the same step again later; do not publish again.
1. git fetch ${REMOTE} && git worktree add --detach ${worktree} ${sha} && cd ${worktree} && bun install --frozen-lockfile && bun run check:release
   Done state: a package of ${version} is on npm. Step 1 passed on ${sha} before the first publish, so a continued run skips it and runs only: cd ${worktree}
   Not done: bun run check:release passes before the first publish. When ${worktree} exists at ${sha}, skip the worktree add.
2. bash scripts/release-owner-steps.sh guard ${version} ${sha} && (cd ${CONSOLE_DIR} && npm publish --auth-type=web) && RELEASE_CONSOLE_PUBLISHED=${version} bash scripts/release-owner-steps.sh guard ${version} ${sha} && RELEASE_CONSOLE_PUBLISHED=${version} npm publish --auth-type=web
   Consecutive publish: both packages run back-to-back within npm's 5-minute web-auth window (keep "Remember me for 5 minutes" checked if prompted) so one publish authorization covers both.
   Skip if ${console_name}@${version} and ${core_name}@${version} are already on npm. Resume if only ${console_name}@${version} is on npm after settle: bash scripts/release-owner-steps.sh guard ${version} ${sha} && npm publish --auth-type=web
3. bash scripts/release-owner-steps.sh wait ${console_name} ${version} && bash scripts/release-owner-steps.sh wait ${core_name} ${version} && bash scripts/release-owner-steps.sh check published ${version}
4. git tag -a v${version} ${sha} -m "${core_name} ${version}" && git push ${REMOTE} v${version}
5. bash scripts/release-owner-steps.sh notes ${version} ${sha} > ${worktree}.notes.md && gh release create v${version} --repo ${slug} --verify-tag --title "${core_name} ${version}" --notes-file ${worktree}.notes.md
6. bash scripts/release-owner-steps.sh check tagged ${version} ${sha}

Post-release steps, a joint decision of the orchestrator and the advisor after step 6 passes:
7. bun add -g ${core_name}@${version} --no-cache && rh update --version ${version}
8. The upgrade steps of the release notes:
${upgrade:-   (the [${version}] section has no Upgrade part)}
9. Each of the orchestrator and advisor seats writes its handoff. Close its old pane, then start it again:
   herdr-app do tab.new --name "\$(rh seats argv orchestrator --repository-id ${repository_id} --json | jq -r .tab)" --space <space> --folder <checkout> --argv "\$(rh seats argv orchestrator --repository-id ${repository_id})"
   herdr-app do pane.split --direction right --pane <orchestrator pane> --argv "\$(rh seats argv advisor --repository-id ${repository_id})"
EOF
}

check_published() {
  local version="$1"
  release_commit "$version" >/dev/null
  bash scripts/check-release-published.sh "$version" --before-tag
  echo "[release-owner] OK: step 3. Both packages read back at ${version}; create the tag next."
}

resolve_expected_release_commit() {
  local version="$1" expected_sha="$2" sha
  verify_remote_main_fresh
  sha="$(git rev-parse -q --verify "${expected_sha}^{commit}" || true)"
  [[ -n "$sha" ]] || fail "expected release commit ${expected_sha} does not exist."
  git merge-base --is-ancestor "$sha" "refs/remotes/$REMOTE/main" 2>/dev/null || fail "$sha is not on $REMOTE/main."
  both_manifests_at_version "$version" "$sha" || fail "package.json and $CONSOLE_DIR/package.json at $sha are not both version ${version}."
  echo "$sha"
}

check_tagged() {
  local version="$1" expected_sha="$2" sha refs tag_commit slug release
  sha="$(resolve_expected_release_commit "$version" "$expected_sha")"
  refs="$(remote_tag_refs "$version")"
  [[ -n "$refs" ]] || fail "tag v${version} is not on $REMOTE."
  tag_commit="$(peeled_tag_commit "$refs")"
  [[ "$tag_commit" == "$sha" ]] || fail "tag v${version} is at $tag_commit, not at the release commit $sha."
  slug="$(repository_slug)"
  release="$(gh release view "v${version}" --repo "$slug" --json tagName,isDraft,isPrerelease)" || fail "GitHub Release v${version} is missing."
  [[ "$(json_field tagName <<<"$release")" == "v${version}" ]] || fail "GitHub Release v${version} names another tag."
  [[ "$(json_field isDraft <<<"$release")" == "false" ]] || fail "GitHub Release v${version} is a draft."
  [[ "$(json_field isPrerelease <<<"$release")" == "false" ]] || fail "GitHub Release v${version} is a prerelease."
  echo "[release-owner] OK: step 6. Tag v${version} and its GitHub Release are at ${sha}."
}

run_with_caller_npm_env() {
  (
    if [[ -n "$ORIG_NPM_USERCONFIG_SET" ]]; then export npm_config_userconfig="$ORIG_NPM_USERCONFIG"; else unset npm_config_userconfig; fi
    if [[ -n "$ORIG_NPM_GLOBALCONFIG_SET" ]]; then export npm_config_globalconfig="$ORIG_NPM_GLOBALCONFIG"; else unset npm_config_globalconfig; fi
    if [[ -n "$ORIG_NPM_CACHE_SET" ]]; then export npm_config_cache="$ORIG_NPM_CACHE"; else unset npm_config_cache; fi
    if [[ -n "$ORIG_NPM_LOGS_DIR_SET" ]]; then export npm_config_logs_dir="$ORIG_NPM_LOGS_DIR"; else unset npm_config_logs_dir; fi
    exec "$@"
  )
}

# Ask for one explicit interactive owner confirmation before mutating anything. Requires an interactive terminal
# and fails closed on non-TTY stdin, non-"yes", empty, or EOF.
confirm_release() {
  local version="$1" sha="$2" console_name="$3" core_name="$4" prompt answer=""
  prompt="Confirm release of ${console_name}@${version} and ${core_name}@${version} at ${sha}? Type 'yes' to continue: "
  if [[ ! -t 0 ]] || ! (: <>/dev/tty) 2>/dev/null; then
    fail "release ${version} at ${sha} requires an interactive terminal for owner confirmation; nothing was published."
  fi
  printf '\n%s' "$prompt" >/dev/tty
  IFS= read -r answer </dev/tty || answer=""
  [[ "$answer" == "yes" ]] || fail "release ${version} at ${sha} not confirmed; nothing was published."
}

# Every caller passes one atomic command so `if !` never suppresses `set -e` across multi-command steps.
run_step() {
  local label="$1"
  shift
  echo "[release-owner] step: ${label}"
  if ! "$@"; then
    fail "step failed (${label}); stopping without running later steps."
  fi
}

ensure_release_worktree() {
  local worktree="$1" sha="$2" repo_common wt_real wt_top wt_common wt_head wt_status
  if [[ -e "$worktree" || -L "$worktree" ]]; then
    [[ ! -L "$worktree" && -d "$worktree" ]] || fail "release worktree path $worktree exists and is not a real directory."
    wt_real="$(cd "$worktree" && pwd -P)" || fail "unable to enter $worktree."
    wt_top="$(git -C "$worktree" rev-parse --show-toplevel 2>/dev/null)" || fail "$worktree exists and is not a git worktree."
    wt_top="$(cd "$wt_top" && pwd -P)" || fail "unable to resolve git top-level of $worktree."
    [[ "$wt_top" == "$wt_real" ]] || fail "$worktree is not a standalone git worktree root."
    repo_common="$(cd "$ROOT" && cd "$(git rev-parse --git-common-dir)" && pwd -P)" || fail "unable to resolve repository git common dir."
    wt_common="$(cd "$worktree" && cd "$(git rev-parse --git-common-dir)" && pwd -P)" || fail "unable to resolve git common dir of $worktree."
    [[ "$wt_common" == "$repo_common" ]] || fail "$worktree is not a worktree of this repository."
    wt_head="$(git -C "$worktree" rev-parse HEAD 2>/dev/null)" || fail "unable to read HEAD in $worktree."
    [[ "$wt_head" == "$sha" ]] || fail "$worktree already exists at $wt_head, not $sha."
    wt_status="$(GIT_OPTIONAL_LOCKS=0 git -C "$worktree" status --porcelain)" || fail "git status failed in $worktree."
    [[ -z "$wt_status" ]] || fail "$worktree already exists with uncommitted changes; clean or remove it before running."
    echo "[release-owner] step: reuse worktree ${worktree} at ${sha}"
  else
    run_step "create worktree ${worktree}" git worktree add --detach "$worktree" "$sha"
  fi
}

run_publish_console() {
  (unset RELEASE_CONSOLE_PUBLISHED && cd "$CONSOLE_DIR" && run_with_caller_npm_env npm publish --auth-type=web)
}

write_release_notes() {
  local version="$1" sha="$2" out="$3"
  bash scripts/release-owner-steps.sh notes "$version" "$sha" > "$out"
}

run_release() {
  local version="$1" sha console_name core_name slug worktree notes_file
  PLAN_SHA=""
  PLAN_CONSOLE_NAME=""
  PLAN_CORE_NAME=""
  PLAN_SLUG=""
  PLAN_REPOSITORY_ID=""
  PLAN_UPGRADE=""
  PLAN_WORKTREE=""

  plan_prepare "$version"
  sha="$PLAN_SHA"
  console_name="$PLAN_CONSOLE_NAME"
  core_name="$PLAN_CORE_NAME"
  slug="$PLAN_SLUG"
  worktree="$PLAN_WORKTREE"
  [[ -n "$sha" && -n "$console_name" && -n "$core_name" && -n "$slug" && -n "$worktree" ]] || fail "plan did not bind release metadata for ${version}."
  print_plan "$version" pending

  confirm_release "$version" "$sha" "$console_name" "$core_name"

  run_step "fetch ${REMOTE}" git fetch "$REMOTE"
  ensure_release_worktree "$worktree" "$sha"
  cd "$worktree"

  run_step "bun install --frozen-lockfile" bun install --frozen-lockfile
  run_step "flush architecture projection" publish_release_projection "$sha" "$ROOT" --allow-install
  echo "Release GO: ${core_name} ${version} at ${sha}"
  run_step "bun run check:release" bun run check:release

  run_step "guard before ${console_name} publish" bash scripts/release-owner-steps.sh guard "$version" "$sha"
  run_step "publish ${console_name}@${version}" run_publish_console
  run_step "guard before ${core_name} publish" env "RELEASE_CONSOLE_PUBLISHED=${version}" bash scripts/release-owner-steps.sh guard "$version" "$sha"
  run_step "publish ${core_name}@${version}" run_with_caller_npm_env env "RELEASE_CONSOLE_PUBLISHED=${version}" npm publish --auth-type=web

  run_step "wait ${console_name}@${version}" bash scripts/release-owner-steps.sh wait "$console_name" "$version"
  run_step "wait ${core_name}@${version}" bash scripts/release-owner-steps.sh wait "$core_name" "$version"
  run_step "check published ${version}" bash scripts/release-owner-steps.sh check published "$version"

  run_step "git tag v${version}" git tag -a "v${version}" "$sha" -m "${core_name} ${version}"
  run_step "git push ${REMOTE} v${version}" git push "$REMOTE" "v${version}"

  notes_file="$NPM_SCRATCH/release-${version}.notes.md"
  run_step "release notes ${version}" write_release_notes "$version" "$sha" "$notes_file"
  run_step "gh release create v${version}" gh release create "v${version}" --repo "$slug" --verify-tag --title "${core_name} ${version}" --notes-file "$notes_file"

  run_step "check tagged ${version}" bash scripts/release-owner-steps.sh check tagged "$version" "$sha"

  echo "[release-owner] OK: release ${core_name} ${version} at ${sha} is published, tagged, and verified. Next: post-release steps 7-9."
}

case "${1:-}" in
  plan)
    [[ $# -eq 2 ]] || usage
    plan_prepare "$2"
    publish_release_projection "$PLAN_SHA" "$ROOT" --allow-install
    print_plan "$2"
    ;;
  run) [[ $# -eq 2 ]] || usage; run_release "$2" ;;
  notes)
    [[ $# -eq 2 || ( $# -eq 3 && -n "$3" ) ]] || usage
    if [[ $# -eq 3 ]]; then
      sha="$(resolve_expected_release_commit "$2" "$3")"
    else
      sha="$(release_commit "$2")"
    fi
    release_notes "$2" "$sha"
    ;;
  guard) [[ $# -eq 3 ]] || usage; guard "$2" "$3" ;;
  wait) [[ $# -eq 3 ]] || usage; wait_for_npm "$2" "$3" ;;
  check)
    case "${2:-}" in
      published) [[ $# -eq 3 ]] || usage; check_published "$3" ;;
      tagged)
        [[ $# -eq 4 && -n "$4" ]] || usage
        check_tagged "$3" "$4"
        ;;
      *) usage ;;
    esac
    ;;
  *) usage ;;
esac
