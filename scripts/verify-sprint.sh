#!/bin/bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "${REPO_HARNESS_TARGET_REPO_ROOT:-}" ]]; then cd "$REPO_HARNESS_TARGET_REPO_ROOT"; fi
BUN_BIN="${REPO_HARNESS_BUN_BIN:-$(command -v bun || true)}"
[[ -n "$BUN_BIN" && -x "$BUN_BIN" && ! -L "$BUN_BIN" ]] || { echo "verify: Bun runtime unavailable" >&2; exit 2; }
base=""
compact=false
tests=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --base) [[ -n "${2:-}" ]] || { echo "verify: --base requires a ref" >&2; exit 2; }; base="$2"; shift 2 ;;
    --compact) compact=true; shift ;;
    --test) [[ -n "${2:-}" ]] || { echo "verify: --test requires a path" >&2; exit 2; }; tests+=("$2"); shift 2 ;;
    --help|-h)
      echo 'Usage: verify-sprint [--compact] [--test <affected-test-file>]... | --base <ref>'
      echo 'Local verification runs typecheck, declared contract checks, and the selected tests once. --compact prints receipts and bounded failure output. --base consumes trusted PR checks without rerunning commands.'
      exit 0 ;;
    *) echo "verify: unsupported argument $1; workflow-stage acceptance flags were removed" >&2; exit 2 ;;
  esac
done
if [[ -n "$base" ]]; then
  [[ "$compact" == false ]] || { echo 'verify: --compact and --base are mutually exclusive' >&2; exit 2; }
  [[ "${#tests[@]}" -eq 0 ]] || { echo 'verify: choose local execution or provider evidence consumption' >&2; exit 2; }
  exec "$BUN_BIN" "$SCRIPT_DIR/merge-gate.ts" run --base "$base"
fi
# Caller-selected paths are explicit inputs, never inferred from plan/contract labels.
"$BUN_BIN" -e '
const fs=require("fs"),p=require("path");const root=fs.realpathSync(process.cwd());
for(const file of process.argv.slice(1)) {
  if(!/^tests\/.*\.(test|spec)\.[cm]?[jt]sx?$/.test(file)||file.split("/").some(x=>!x||x==="."||x==="..")) throw Error("invalid affected test path: "+file);
  const target=fs.realpathSync(p.resolve(root,file)),rel=p.relative(root,target);
  if(rel.startsWith("..")||p.isAbsolute(rel)||!fs.statSync(target).isFile()) throw Error("affected test escapes repository: "+file);
}
' ${tests[@]+"${tests[@]}"}

if [[ "$compact" == true ]]; then
  log_dir="$(mktemp -d "${TMPDIR:-/tmp}/rh-verify.XXXXXXXX")"
  trap 'rm -rf -- "$log_dir"' EXIT
fi

run_step() {
  local step="$1"
  shift
  if [[ "$compact" == false ]]; then
    "$@"
    return
  fi

  local log="$log_dir/${step//:/-}.log" excerpt="$log_dir/excerpt" status
  if "$@" > "$log" 2>&1; then
    printf '[verify] OK %s\n' "$step"
  else
    status=$?
    printf '[verify] FAIL %s (exit %s)\n' "$step" "$status" >&2
    tail -n 80 "$log" | tail -c 4096 > "$excerpt"
    if ! cmp -s "$log" "$excerpt"; then
      printf '[verify] Full log: %s (removed on exit)\n' "$log" >&2
    fi
    cat "$excerpt" >&2
    exit "$status"
  fi
}

run_step check:type "$BUN_BIN" run check:type
contract_checks="$("$BUN_BIN" -e '
const scripts = require("./package.json").scripts ?? {};
for (const check of process.argv.slice(1)) {
  if (Object.hasOwn(scripts, check)) console.log(check);
}
' check:state-boundaries check:cli-manifest)"
while IFS= read -r -u 3 check && [[ -n "$check" ]]; do
  run_step "$check" "$BUN_BIN" run "$check" 3<&-
done 3<<< "$contract_checks"

if [[ "${#tests[@]}" -gt 0 ]]; then
  # The owning package test script prepares the startup environment before Bun
  # starts. Its `bun` resolves to the trusted runtime that this helper checked.
  PATH="$(dirname "$BUN_BIN"):$PATH" run_step tests "$BUN_BIN" run test -- "${tests[@]}" --timeout 60000 --max-concurrency 1
elif [[ "$compact" == false ]]; then
  echo '[verify] typecheck completed; no affected tests were selected or claimed.'
fi
if [[ "$compact" == true ]]; then
  echo '[verify] PASS'
fi
