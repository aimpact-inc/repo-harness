#!/usr/bin/env bash
set -euo pipefail

# `plan` runs read-only preflight and prints the command list. `notes`, `guard`, `wait` and `check` read
# Git, npm and GitHub. `desktop` downloads the Desktop archives of the release commit. `run` asks for owner confirmation before executing steps 1-6 from the release worktree.

CALLER_DIR="$(pwd -P)"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

REMOTE="${RELEASE_REMOTE:-origin}"
NPM_RELEASE_REGISTRY="${NPM_RELEASE_REGISTRY:-https://registry.npmjs.org/}"
unset GH_REPO
export GH_HOST=github.com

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
  echo "usage: $0 plan <version> | run <version> | notes <version> [<sha>] | guard <version> <sha> | wait <package> <version> | desktop <version> <sha> | tag <version> <sha> | release <version> <sha> | check published <version> | check tagged <version> <sha>" >&2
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

package_at_version() {
  local version="$1" sha="$2"
  [[ "$(manifest_version_at "$sha" package.json)" == "$version" ]]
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
  package_at_version "$version" "$sha^1" || return 0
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
# version's manifest, ## [<version>] section, or -repo-harness-<version>.md checklist while
# holding the version in package.json.
release_commit() {
  local version="$1" sha fallback_sha candidate
  verify_remote_main_fresh
  sha=""
  fallback_sha=""
  for candidate in $(git log "$REMOTE/main" --first-parent --format=%H -- package.json docs/CHANGELOG.md deploy/release-checklists); do
    package_at_version "$version" "$candidate" || continue
    commit_changes_release_surface "$version" "$candidate" || continue
    if has_release_notes "$version" "$candidate"; then
      sha="$candidate"
      break
    fi
    [[ -n "$fallback_sha" ]] || fallback_sha="$candidate"
  done
  sha="${sha:-$fallback_sha}"
  [[ -n "$sha" ]] || fail "no first-parent commit on $REMOTE/main sets package.json to version ${version}."
  echo "$sha"
}

# The CHANGELOG section of the version at the release commit, without its heading.
release_notes() {
  local version="$1" sha="$2" notes
  notes="$(changelog_section "$version" "$sha" 0 1)"
  [[ -n "${notes//[[:space:]]/}" ]] || fail "docs/CHANGELOG.md at $sha has no [${version}] section."
  printf '%s\n' "$notes"
}

package_name() {
  local sha="$1"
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

# A release ships Desktop. The terminal installers download these names from the GitHub Release.
DESKTOP_ARCHIVES=(
  repo-harness-desktop-macos-arm64.tar.gz
  repo-harness-desktop-macos-x64.tar.gz
  repo-harness-desktop-linux-x64.tar.gz
  repo-harness-desktop-windows-x64.zip
)

# <dir>/files holds the archives and their .sha256 files. <dir>/manifest binds them: the repository, the Git tree and the
# run that built them, then one line for each file, equal to what GitHub reports for the uploaded file.
release_desktop_dir() {
  echo "$(release_worktree "$1").desktop"
}

# The digest in a .sha256 file. Anything but one lowercase SHA-256 digest and a newline fails.
sidecar_digest() {
  local digest
  digest="$(<"$1")"
  [[ "$digest" =~ ^[0-9a-f]{64}$ && "$(wc -c <"$1")" -eq 65 ]] || fail "${1##*/} holds no lowercase SHA-256 digest."
  echo "$digest"
}

desktop_file_lines() {
  local dir="$1" archive name actual digest count
  for archive in "${DESKTOP_ARCHIVES[@]}"; do
    for name in "$archive" "$archive.sha256"; do
      [[ -f "$dir/$name" && ! -L "$dir/$name" ]] || fail "$dir has no regular file $name."
      actual="$(shasum -a 256 "$dir/$name")" || fail "unable to hash $dir/$name."
      echo "sha256:${actual%% *} uploaded $name"
      [[ "$name" == "$archive" ]] || continue
      digest="$(sidecar_digest "$dir/$name.sha256")" || exit 1
      [[ "${actual%% *}" == "$digest" ]] || fail "$name has the digest ${actual%% *}, its .sha256 file names $digest."
    done
  done
  count="$(find "$dir" -mindepth 1 | wc -l)"
  ((count == 2 * ${#DESKTOP_ARCHIVES[@]})) || fail "$dir holds other files than the ${#DESKTOP_ARCHIVES[@]} archives and their .sha256 files."
}

desktop_origin_lines() {
  local tree
  tree="$(git rev-parse "$2^{tree}")" || fail "git rev-parse of the tree of $2 failed."
  printf 'repository %s\ntree %s\n' "$1" "$tree"
}

# The archives must be the ones that `desktop` downloaded for this repository and this release tree.
verify_desktop() {
  local version="$1" sha="$2" slug="$3" dir origin lines
  dir="$(release_desktop_dir "$version")"
  [[ -d "$dir" && ! -L "$dir" ]] || fail "the Desktop archives are missing: $dir does not exist. A release needs Desktop: run the desktop command of step 1."
  [[ -f "$dir/manifest" && ! -L "$dir/manifest" ]] || fail "$dir has no manifest. Remove that directory and run the desktop command of step 1."
  origin="$(desktop_origin_lines "$slug" "$sha")" || exit 1
  [[ "$(sed -n 3p "$dir/manifest")" =~ ^run\ [1-9][0-9]*$ ]] || fail "$dir/manifest names no Desktop run. Remove that directory and run the desktop command of step 1."
  [[ "$(head -n 2 "$dir/manifest")" == "$origin" ]] || fail "$dir holds the archives of another commit or repository. Remove that directory and run the desktop command of step 1."
  lines="$(desktop_file_lines "$dir/files")" || exit 1
  [[ "$(tail -n +4 "$dir/manifest")" == "$lines" ]] || fail "the files in $dir differ from the downloaded build. Remove that directory and run the desktop command of step 1."
}

# Prints a successful Desktop run that built the tree of the release commit. The squash merge of the release branch
# keeps the tree, so a run on that branch counts. A pull_request run builds a merge commit and does not count.
desktop_run() {
  local slug="$1" tree="$2"
  gh api "repos/$slug/actions/workflows/desktop.yml/runs?status=success&per_page=100" \
    --jq "[.workflow_runs[] | select(.event != \"pull_request\" and .head_commit.tree_id == \"$tree\") | .id][0] // empty"
}

# Download the Desktop archives that were built from the tree of the release commit. A replay verifies the directory.
desktop_archives() {
  local version="$1" sha dir slug origin run_id stage name files file lines
  sha="$(resolve_expected_release_commit "$version" "$2")"
  slug="$(repository_slug "$sha")" || exit 1
  dir="$(release_desktop_dir "$version")"
  if [[ ! -e "$dir" && ! -L "$dir" ]]; then
    origin="$(desktop_origin_lines "$slug" "$sha")"
    run_id="$(desktop_run "$slug" "${origin##* }")" || fail "unable to read the Desktop runs of $slug."
    [[ -n "$run_id" ]] || fail "no successful Desktop run built the tree of ${sha}. While $REMOTE/main is at that commit, run: gh workflow run desktop.yml --repo $slug --ref main. Continue when the run is green."
    stage="$NPM_SCRATCH/desktop"
    mkdir -p "$stage/files"
    gh run download "$run_id" --repo "$slug" --dir "$NPM_SCRATCH/artifacts" || fail "unable to download the archives of the Desktop run $run_id. GitHub keeps them for 7 days; an older run must run again."
    for name in "${DESKTOP_ARCHIVES[@]}"; do
      files="$(find "$NPM_SCRATCH/artifacts" -type f \( -name "$name" -o -name "$name.sha256" \))"
      [[ "$(grep -c . <<<"$files")" == 2 ]] || fail "the Desktop run $run_id has no single $name with its .sha256 file. The desktop.yml of the release commit must build and upload both."
      while IFS= read -r file; do mv "$file" "$stage/files/"; done <<<"$files"
    done
    lines="$(desktop_file_lines "$stage/files")"
    printf '%s\nrun %s\n%s\n' "$origin" "$run_id" "$lines" >"$stage/manifest"
    mv "$stage" "$dir"
    echo "[release-owner] Desktop run ${run_id} built the tree of ${sha}."
  fi
  verify_desktop "$version" "$sha" "$slug"
  echo "[release-owner] OK: ${#DESKTOP_ARCHIVES[@]} Desktop archives are in ${dir}."
}

is_published_on_npm() {
  local spec="$1" version="$2"
  [[ "$(npm view "$spec" version --registry "$NPM_RELEASE_REGISTRY" 2>/dev/null || true)" == "$version" ]]
}

github_release_target() {
  bun -e '
    const url = (await Bun.stdin.text()).slice(0, -1);
    const match = /^(?:https:\/\/(?:[^\/@?#\\\s]+@)?github\.com(?::443)?\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9_.-]+)$/i.exec(url);
    if (!match || match[0] !== url) process.exit(1);
    const repo = match[2].toLowerCase().replace(/\.git$/, "");
    if (!repo || repo === "." || repo === "..") process.exit(1);
    console.log(`github.com/${match[1].toLowerCase()}/${repo}`);
  ' 2>/dev/null <<<"$1"
}

# The launcher owns the guard because the pinned commit can predate the tag destination check.
# Before publication, also refuse a saved SHA superseded by a newer same-version amendment.
guard() {
  local version="$1" sha="$2" expected core_name latest_sha slug push_urls push_url push_target
  expected="$(cd "$(release_worktree "$version")" 2>/dev/null && pwd -P)" || fail "$(release_worktree "$version") does not exist."
  [[ "$CALLER_DIR" == "$expected" ]] || fail "the checkout is $CALLER_DIR, not $expected."
  cd "$expected"
  checkout_is_release "$version" "$sha"
  slug="$(repository_slug "$sha")" || exit 1
  push_urls="$(git remote get-url --push --all -- "$REMOTE" 2>/dev/null)" || fail "cannot resolve push destinations for $REMOTE."
  while IFS= read -r push_url; do
    push_target="$(github_release_target "$push_url")" || fail "unsupported push destination for $REMOTE."
    [[ "$push_target" == "github.com/$slug" ]] || fail "$REMOTE push destination does not match its fetch target."
  done <<<"$push_urls"
  core_name="$(package_name "$sha")"
  if ! is_published_on_npm "${core_name}@${version}" "$version"; then
    verify_remote_main_fresh
    latest_sha="$(release_commit "$version")"
    [[ "$latest_sha" == "$sha" ]] || fail "saved release commit $sha is superseded by $latest_sha on $REMOTE/main; regenerate the plan with: bash scripts/release-owner-steps.sh plan ${version}"
    # npm never gets a version alone: the archives of its Desktop must be ready first.
    verify_desktop "$version" "$sha" "$slug"
  fi
  echo "[release-owner] OK: guard. $expected is the release commit $sha at ${version}."
}

# The publish runs from this checkout, so it must be the release commit, unchanged, at the version.
checkout_is_release() {
  local version="$1" sha="$2" head status got
  head="$(git rev-parse HEAD)" || fail "git rev-parse HEAD failed."
  [[ "$head" == "$sha" ]] || fail "HEAD is $head, not the release commit $sha."
  # No optional locks: git status must not refresh the index of the release checkout.
  status="$(GIT_OPTIONAL_LOCKS=0 git status --porcelain)" || fail "git status failed."
  [[ -z "$status" ]] || fail "the checkout has changes; publish only the release commit."
  got="$(json_field version < package.json)"
  [[ "$got" == "$version" ]] || fail "package.json has version $got, not ${version}."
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

# The GitHub repository of the release remote. It must be the one that package.json of the release commit names: the
# Desktop files of a fork must never reach an npm publish. A repository that the environment selects for gh never counts.
repository_slug() {
  local sha="$1" url target package_url package_target
  url="$(git -C "$ROOT" remote get-url -- "$REMOTE" 2>/dev/null)" || fail "cannot resolve the fetch target for $REMOTE."
  target="$(github_release_target "$url")" || fail "unsupported fetch target for $REMOTE."
  package_url="$(git show "$sha:package.json" | json_field repository.url)" || fail "unable to read package.json at $sha."
  package_target="$(github_release_target "${package_url#git+}")" || fail "package.json at $sha names no GitHub repository."
  [[ "$target" == "$package_target" ]] || fail "$REMOTE is not $package_target, the repository in package.json. Set RELEASE_REMOTE to the remote of that repository."
  echo "${target#github.com/}"
}

# The release commit of the version, with its CHANGELOG section, package unpublished and no tag. Prints the commit.
preflight() {
  local version="$1" sha core_name remote_tag local_tag
  sha="$(release_commit "$version")"
  # Notes and readbacks use the release commit's copy of the script.
  git cat-file -e "$sha:scripts/release-owner-steps.sh" 2>/dev/null || fail "the release commit $sha has no scripts/release-owner-steps.sh; release a commit that has it."
  release_notes "$version" "$sha" >/dev/null
  core_name="$(package_name "$sha")"
  [[ -n "$core_name" ]] || fail "package.json at $sha names no package."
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

plan_prepare() {
  local version="$1" sha slug repository_id core_name upgrade worktree
  sha="$(preflight "$version")"
  core_name="$(package_name "$sha")"
  slug="$(repository_slug "$sha")" || exit 1
  repository_id="$(gh api "repos/$slug" --jq .id)" || fail "gh api repos/$slug failed."
  upgrade="$(release_notes "$version" "$sha" | awk '/^### Upgrade/ { found = 1; next } /^### / { found = 0 } found { print }')"
  worktree="$(release_worktree "$version")"
  PLAN_SHA="$sha"
  PLAN_CORE_NAME="$core_name"
  PLAN_REPOSITORY_ID="$repository_id"
  PLAN_UPGRADE="$upgrade"
  PLAN_WORKTREE="$worktree"
}

print_plan() {
  local version="$1"
  local mode="${2:-go}"
  local sha="$PLAN_SHA"
  local core_name="$PLAN_CORE_NAME"
  local repository_id="$PLAN_REPOSITORY_ID"
  local upgrade="$PLAN_UPGRADE"
  local worktree="$PLAN_WORKTREE"
  local heading launcher_script release_remote
  printf -v launcher_script '%q' "$ROOT/scripts/release-owner-steps.sh"
  printf -v release_remote '%q' "$REMOTE"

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
A step whose result shows it is done (npm shows the version, the tag is at ${sha}) is skipped. Step 5 always runs again after an interruption: it keeps the uploaded files and adds the missing ones. A wait inside step 3 follows publishes that exited 0: when it fails, run the same step again later; do not publish again.
1. git fetch ${release_remote} && RELEASE_REMOTE=${release_remote} bash ${launcher_script} desktop ${version} ${sha} && git worktree add --detach ${worktree} ${sha} && cd ${worktree} && bun install --frozen-lockfile
   Done state: a package of ${version} is on npm. Step 1 passed on ${sha} before the first publish, so a continued run skips it and runs only: cd ${worktree}
   When ${worktree} exists at ${sha}, skip the worktree add.
2. RELEASE_REMOTE=${release_remote} bash ${launcher_script} guard ${version} ${sha} && npm publish --auth-type=web
   Skip if ${core_name}@${version} is already on npm.
3. bash scripts/release-owner-steps.sh wait ${core_name} ${version} && RELEASE_REMOTE=${release_remote} bash scripts/release-owner-steps.sh check published ${version}
4. RELEASE_REMOTE=${release_remote} bash ${launcher_script} tag ${version} ${sha}
5. RELEASE_REMOTE=${release_remote} bash ${launcher_script} release ${version} ${sha}
6. RELEASE_REMOTE=${release_remote} bash scripts/release-owner-steps.sh check tagged ${version} ${sha}

Post-release steps, a joint decision of the orchestrator and a council member from a different model family after step 6 passes:
7. cd ${worktree} && REPO_HARNESS_VERSION=${version} sh install.sh && rh update --version ${version}
8. The upgrade steps of the release notes:
${upgrade:-   (the [${version}] section has no Upgrade part)}
9. The orchestrator seat writes its handoff. Close its old pane, then start it again:
   herdr-app do tab.new --name "\$(rh seats argv orchestrator --repository-id ${repository_id} --json | jq -r .tab)" --space <space> --folder <checkout> --argv "\$(rh seats argv orchestrator --repository-id ${repository_id})"
EOF
}

check_published() {
  local version="$1"
  release_commit "$version" >/dev/null
  bash scripts/check-release-published.sh "$version" --before-tag
  echo "[release-owner] OK: step 3. Package read back at ${version}; create the tag next."
}

resolve_expected_release_commit() {
  local version="$1" expected_sha="$2" sha
  verify_remote_main_fresh
  sha="$(git rev-parse -q --verify "${expected_sha}^{commit}" || true)"
  [[ -n "$sha" ]] || fail "expected release commit ${expected_sha} does not exist."
  git merge-base --is-ancestor "$sha" "refs/remotes/$REMOTE/main" 2>/dev/null || fail "$sha is not on $REMOTE/main."
  package_at_version "$version" "$sha" || fail "package.json at $sha is not version ${version}."
  echo "$sha"
}

# Create annotated tag v<version> at <sha> and push it to $REMOTE from the caller's checkout.
# On replay, if the local tag already peels to <sha>, skip creation and retry only the push.
# If the local tag resolves to another SHA, fail closed before any push with both SHAs and a recovery command.
tag_release() {
  local version="$1" expected_sha="$2" sha core_name local_tag_rc tag_commit_rc tag_sha peeled_sha recovery_remote recovery_script
  cd "$CALLER_DIR" || fail "unable to enter ${CALLER_DIR}."
  sha="$(git rev-parse -q --verify "${expected_sha}^{commit}" || true)"
  [[ -n "$sha" ]] || fail "expected release commit ${expected_sha} does not exist."
  package_at_version "$version" "$sha" || fail "package.json at $sha is not version ${version}."
  core_name="$(package_name "$sha")"
  [[ -n "$core_name" ]] || fail "package.json at $sha names no package."

  local_tag_rc=0
  git rev-parse -q --verify "refs/tags/v${version}" >/dev/null || local_tag_rc=$?
  if [[ "$local_tag_rc" == 0 ]]; then
    tag_commit_rc=0
    tag_sha="$(git rev-parse -q --verify "refs/tags/v${version}^{commit}")" || tag_commit_rc=$?
    if [[ "$tag_commit_rc" == 0 && "$tag_sha" == "$sha" ]]; then
      echo "[release-owner] local tag v${version} already exists at ${sha}; skipping tag creation and retrying push to ${REMOTE}."
    elif [[ "$tag_commit_rc" == 0 ]]; then
      printf -v recovery_remote '%q' "$REMOTE"
      printf -v recovery_script '%q' "$ROOT/scripts/release-owner-steps.sh"
      fail "local tag v${version} resolves to ${tag_sha}, not bound release commit ${sha}; refusing to push. Delete the wrong local tag and rerun: git tag -d v${version} && RELEASE_REMOTE=${recovery_remote} bash ${recovery_script} tag ${version} ${sha}"
    elif [[ "$tag_commit_rc" == 1 ]]; then
      peeled_sha="$(git rev-parse -q --verify "refs/tags/v${version}^{}")" || fail "git rev-parse of tag v${version}^{} failed."
      printf -v recovery_remote '%q' "$REMOTE"
      printf -v recovery_script '%q' "$ROOT/scripts/release-owner-steps.sh"
      fail "local tag v${version} resolves to non-commit object ${peeled_sha}, not bound release commit ${sha}; refusing to push. Delete the wrong local tag and rerun: git tag -d v${version} && RELEASE_REMOTE=${recovery_remote} bash ${recovery_script} tag ${version} ${sha}"
    else
      fail "git rev-parse of tag v${version}^{commit} failed."
    fi
  elif [[ "$local_tag_rc" == 1 ]]; then
    git tag -a "v${version}" "$sha" -m "${core_name} ${version}" || fail "git tag -a v${version} ${sha} failed."
  else
    fail "git rev-parse of tag v${version} failed."
  fi

  git push "$REMOTE" "refs/tags/v${version}" || fail "git push ${REMOTE} refs/tags/v${version} failed."
  echo "[release-owner] OK: step 4. Tag v${version} is pushed to ${REMOTE} at ${sha}."
}

release_file_lines() {
  gh release view "v$2" --repo "$1" --json assets --jq '.assets[] | "\(.digest) \(.state) \(.name)"' || fail "unable to read the files of the GitHub Release v$2."
}

# The GitHub Release must hold exactly the files of the manifest, with the digests that GitHub computed.
match_release_files() {
  local version="$1" slug="$2" dir actual
  dir="$(release_desktop_dir "$version")"
  actual="$(release_file_lines "$slug" "$version")" || exit 1
  [[ "$(sort <<<"$actual")" == "$(tail -n +4 "$dir/manifest" | sort)" ]] || fail "the files of the GitHub Release v${version} differ from the Desktop build in $dir/manifest."
}

# An interrupted step 5 leaves its own draft. A release with another title, other notes or a file of another build is not
# that draft, and nothing is written to it.
check_own_release() {
  local version="$1" sha="$2" slug="$3" json="$4" manifest files line name field expected actual
  expected="$(release_notes "$version" "$sha")" || exit 1
  actual="$(json_field body <"$json" | tr -d '\r')"
  [[ "$actual" == "$expected" ]] || fail "the GitHub Release v${version} has other notes than docs/CHANGELOG.md at $sha. It is not the draft of this step; check it on GitHub."
  for field in "name $(package_name "$sha") ${version}" "tagName v${version}" "isPrerelease false"; do
    actual="$(json_field "${field%% *}" <"$json")"
    [[ "$actual" == "${field#* }" ]] || fail "the GitHub Release v${version} has another ${field%% *} than '${field#* }'. It is not the draft of this step; check it on GitHub."
  done
  manifest="$(release_desktop_dir "$version")/manifest"
  files="$(release_file_lines "$slug" "$version")" || exit 1
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    name="${line##* }"
    grep -Fxq "$line" "$manifest" && continue
    [[ "$line" == *" uploaded "* ]] || fail "the upload of $name to v${version} is not complete. If no upload runs, remove it with: gh release delete-asset v${version} $name --repo $slug --yes. Then run this step again."
    fail "the GitHub Release v${version} has a file $name that is not of the Desktop build in $manifest. Check it on GitHub."
  done <<<"$files"
}

# Create the GitHub Release as a draft, upload the Desktop files, compare the digests and only then publish it. After an
# interruption, a second run adds the missing files. It never deletes or replaces a file.
release_github() {
  local version="$1" sha slug dir refs json line name
  sha="$(resolve_expected_release_commit "$version" "$2")"
  slug="$(repository_slug "$sha")" || exit 1
  verify_desktop "$version" "$sha" "$slug"
  dir="$(release_desktop_dir "$version")"
  refs="$(remote_tag_refs "$version")"
  [[ "$(peeled_tag_commit "$refs")" == "$sha" ]] || fail "tag v${version} on $REMOTE is not at the release commit $sha."
  json="$NPM_SCRATCH/release.json"
  if ! gh release view "v${version}" --repo "$slug" --json tagName,name,body,isDraft,isPrerelease >"$json" 2>"$NPM_SCRATCH/release-view"; then
    grep -Fq "release not found" "$NPM_SCRATCH/release-view" || { cat "$NPM_SCRATCH/release-view" >&2; fail "unable to read the GitHub Release v${version}."; }
    release_notes "$version" "$sha" >"$NPM_SCRATCH/notes.md"
    gh release create "v${version}" --repo "$slug" --draft --verify-tag --title "$(package_name "$sha") ${version}" --notes-file "$NPM_SCRATCH/notes.md" || fail "gh release create failed."
    gh release view "v${version}" --repo "$slug" --json tagName,name,body,isDraft,isPrerelease >"$json" || fail "unable to read the draft v${version}. Run this step again."
  fi
  check_own_release "$version" "$sha" "$slug" "$json"
  if [[ "$(json_field isDraft <"$json")" == true ]]; then
    while IFS= read -r line; do
      name="${line##* }"
      # Read the state again before each upload: an earlier upload can still end while this run works.
      release_has_file "$slug" "$version" "$line" && continue
      # Without --clobber gh refuses a name that exists. That is no error when the file is the right one.
      gh release upload "v${version}" "$dir/files/$name" --repo "$slug" </dev/null || release_has_file "$slug" "$version" "$line" ||
        fail "the upload of $name failed. Run this step again; it keeps the uploaded files."
    done < <(tail -n +4 "$dir/manifest")
    match_release_files "$version" "$slug"
    gh release edit "v${version}" --repo "$slug" --verify-tag --draft=false --latest || fail "unable to publish the draft v${version}. Run this step again."
  fi
  match_release_files "$version" "$slug"
  echo "[release-owner] OK: step 5. The GitHub Release v${version} holds the Desktop files."
}

release_has_file() {
  local files
  files="$(release_file_lines "$1" "$2")" || exit 1
  grep -Fxq "$3" <<<"$files"
}

check_tagged() {
  local version="$1" expected_sha="$2" sha refs tag_commit slug release
  sha="$(resolve_expected_release_commit "$version" "$expected_sha")"
  refs="$(remote_tag_refs "$version")"
  [[ -n "$refs" ]] || fail "tag v${version} is not on $REMOTE."
  tag_commit="$(peeled_tag_commit "$refs")"
  [[ "$tag_commit" == "$sha" ]] || fail "tag v${version} is at $tag_commit, not at the release commit $sha."
  slug="$(repository_slug "$sha")" || exit 1
  release="$(gh release view "v${version}" --repo "$slug" --json tagName,isDraft,isPrerelease)" || fail "GitHub Release v${version} is missing."
  [[ "$(json_field tagName <<<"$release")" == "v${version}" ]] || fail "GitHub Release v${version} names another tag."
  [[ "$(json_field isDraft <<<"$release")" == "false" ]] || fail "GitHub Release v${version} is a draft."
  [[ "$(json_field isPrerelease <<<"$release")" == "false" ]] || fail "GitHub Release v${version} is a prerelease."
  verify_desktop "$version" "$sha" "$slug"
  match_release_files "$version" "$slug"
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
  local version="$1" sha="$2" core_name="$3" prompt answer=""
  prompt="Confirm release of ${core_name}@${version} at ${sha}? Type 'yes' to continue: "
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

run_release() {
  local version="$1" sha core_name worktree
  PLAN_SHA=""
  PLAN_CORE_NAME=""
  PLAN_REPOSITORY_ID=""
  PLAN_UPGRADE=""
  PLAN_WORKTREE=""

  plan_prepare "$version"
  sha="$PLAN_SHA"
  core_name="$PLAN_CORE_NAME"
  worktree="$PLAN_WORKTREE"
  [[ -n "$sha" && -n "$core_name" && -n "$worktree" ]] || fail "plan did not bind release metadata for ${version}."
  print_plan "$version" pending

  confirm_release "$version" "$sha" "$core_name"

  run_step "fetch ${REMOTE}" git fetch "$REMOTE"
  run_step "Desktop archives ${version}" env "RELEASE_REMOTE=${REMOTE}" bash "$ROOT/scripts/release-owner-steps.sh" desktop "$version" "$sha"
  ensure_release_worktree "$worktree" "$sha"
  cd "$worktree"

  run_step "bun install --frozen-lockfile" bun install --frozen-lockfile
  echo "Release GO: ${core_name} ${version} at ${sha}"

  run_step "guard before ${core_name} publish" bash "$ROOT/scripts/release-owner-steps.sh" guard "$version" "$sha"
  run_step "publish ${core_name}@${version}" run_with_caller_npm_env npm publish --auth-type=web

  run_step "wait ${core_name}@${version}" bash scripts/release-owner-steps.sh wait "$core_name" "$version"
  run_step "check published ${version}" bash scripts/release-owner-steps.sh check published "$version"

  run_step "tag v${version}" env "RELEASE_REMOTE=${REMOTE}" bash "$ROOT/scripts/release-owner-steps.sh" tag "$version" "$sha"

  run_step "GitHub Release v${version}" env "RELEASE_REMOTE=${REMOTE}" bash "$ROOT/scripts/release-owner-steps.sh" release "$version" "$sha"

  run_step "check tagged ${version}" bash scripts/release-owner-steps.sh check tagged "$version" "$sha"

  echo "[release-owner] OK: release ${core_name} ${version} at ${sha} is published with Desktop, tagged, and verified. Next: post-release steps 7-9."
}

case "${1:-}" in
  plan)
    [[ $# -eq 2 ]] || usage
    plan_prepare "$2"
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
  desktop) [[ $# -eq 3 && -n "$3" ]] || usage; desktop_archives "$2" "$3" ;;
  release) [[ $# -eq 3 && -n "$3" ]] || usage; release_github "$2" "$3" ;;
  tag)
    [[ $# -eq 3 && -n "$2" && -n "$3" ]] || usage
    tag_release "$2" "$3"
    ;;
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
