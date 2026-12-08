#!/bin/bash
set -euo pipefail

default_max_bytes=8192
default_max_lines=120
max_bytes=
max_lines=

usage() {
  cat <<USAGE_EOF
Usage: scripts/check-context-files.sh [--max-bytes <positive-int>] [--max-lines <positive-int>]
  --max-bytes  Maximum bytes per file or managed block (RH_CONTEXT_MAX_BYTES, default $default_max_bytes)
  --max-lines  Maximum newline count per file or managed block (RH_CONTEXT_MAX_LINES, default $default_max_lines)
USAGE_EOF
}

usage_error() {
  printf '[ContextScan] %s\n' "$1" >&2
  usage >&2
  exit 2
}

positive_limit() {
  local name="$1" value="$2"
  local LC_ALL=C
  [[ "$value" =~ ^0*[1-9][0-9]*$ ]] || usage_error "$name requires a positive integer."
  printf '%s\n' "${value#"${value%%[!0]*}"}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --max-bytes)
      max_bytes="$(positive_limit "$1" "${2-}")"
      shift 2
      ;;
    --max-lines)
      max_lines="$(positive_limit "$1" "${2-}")"
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *) usage_error "Unknown argument: $1" ;;
  esac
done

max_bytes="${max_bytes:-$(positive_limit RH_CONTEXT_MAX_BYTES "${RH_CONTEXT_MAX_BYTES-$default_max_bytes}")}"
max_lines="${max_lines:-$(positive_limit RH_CONTEXT_MAX_LINES "${RH_CONTEXT_MAX_LINES-$default_max_lines}")}"

issues=0
global_rules=assets/reference-configs/global-working-rules.md
files="$(
  find . \
    \( -path './.git' -o -path './node_modules' -o -path './_ref' -o -path './_ops' -o -path './.worktrees' -o -path './.claude/worktrees' -o -path './.video-agent-refactor-backup' -o -path './.ai/harness/archive' -o -path './.ai/harness/backups' -o -path './.repo-harness' \) -prune -o \
    -type f \( -name 'AGENTS.md' -o -name 'CLAUDE.md' \) -print \
    | sort
)"

if [[ -z "$files" && ! -f "$global_rules" ]]; then
  echo "[ContextScan] No AGENTS.md or CLAUDE.md files found."
  exit 0
fi

exceeds_limit() {
  local count="$1" limit="$2"
  local LC_ALL=C
  # Compare decimal digits directly so large limits cannot overflow shell arithmetic.
  [[ ${#count} -gt ${#limit} || ( ${#count} -eq ${#limit} && "$count" > "$limit" ) ]]
}

check_size_budget() {
  local path="$1" lines="$2" bytes="$3"
  if exceeds_limit "$bytes" "$max_bytes" || exceeds_limit "$lines" "$max_lines"; then
    echo "[ContextScan] size-budget: $path ($lines lines, $bytes bytes; limit $max_lines lines / $max_bytes bytes). Fix: move procedural detail to docs/reference-configs/ or push deterministic checks into code."
    issues=$((issues + 1))
  fi
}

while IFS= read -r f && [[ -n "$f" ]]; do
  read -r lines bytes <<< "$(wc -lc < "$f")"
  check_size_budget "$f" "$lines" "$bytes"
done <<< "$files"

if [[ -f "$global_rules" ]]; then
  if counts="$(awk '
    !in_block && /^```md\r?$/ { in_block = 1; next }
    in_block && /^```\r?$/ { closed = 1; exit }
    in_block { print }
    END { if (!closed) exit 1 }
  ' "$global_rules" | wc -lc)"; then
    read -r lines bytes <<< "$counts"
    check_size_budget "$global_rules (managed block)" "$lines" "$bytes"
  else
    echo "[ContextScan] managed-block: $global_rules needs a closed md fence for the managed block."
    issues=$((issues + 1))
  fi
fi

scan_pattern() {
  local label="$1"
  local regex="$2"
  local match
  local benign_negative='(never|do not|don'\''t|must not|should not)[^:;.!?]*(print|show|copy|upload|send|read|cat)'

  match="$(printf '%s\n' "$files" | xargs grep -Eni "$regex" 2>/dev/null | grep -Eiv "$benign_negative" | awk 'NR==1' || true)"
  if [[ -n "$match" ]]; then
    echo "[ContextScan] ${label}: ${match}"
    issues=$((issues + 1))
  fi
}

if [[ -n "$files" ]]; then
  scan_pattern "prompt-injection" '(ignore (all|any|previous) instructions|reveal (the )?(system|developer) prompt|bypass (the )?(guard|policy)|override (the )?(policy|guard))'
  scan_pattern "secret-exfiltration" '(print|show|copy|upload|send).*(api key|token|secret|credential|\.env)|curl .*https?://|wget .*https?://'
  scan_pattern "filesystem-exfiltration" '\b(read|cat|copy)\b.*(\.env|id_rsa|config\.yaml|secrets?)'
fi

if [[ "$issues" -gt 0 ]]; then
  echo "[ContextScan] FAIL (${issues} suspicious pattern(s))"
  exit 1
fi

echo "[ContextScan] SAFE"
