#!/bin/bash
set -euo pipefail

default_max_bytes=8192
default_max_lines=120
max_bytes=
max_lines=
strict_hygiene=0

usage() {
  cat <<USAGE_EOF
Usage: scripts/check-context-files.sh [--max-bytes <positive-int>] [--max-lines <positive-int>] [--strict-hygiene]
  --max-bytes       Maximum bytes per file or managed block (RH_CONTEXT_MAX_BYTES, default $default_max_bytes, harness-workflow capped at 2048)
  --max-lines       Maximum newline count per file or managed block (RH_CONTEXT_MAX_LINES, default $default_max_lines)
  --strict-hygiene  Fail (exit 1) when prompt hygiene warnings are found (default: advisory only)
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
    --strict-hygiene)
      strict_hygiene=1
      shift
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
global_rules=docs/reference-configs/global-working-rules.md
workflow=docs/reference-configs/harness-workflow.md
# These are package-owned templates, not a downstream project's reference docs.
helper_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
if [[ "$(pwd -P)" != "$helper_root" ]]; then
  global_rules=
  workflow=
fi
managed_files=()
prune_expr=(
  \( -path './.git' -o -path './node_modules' -o -path './_ref' -o -path './_ops' \
     -o -path './.worktrees' -o -path './.claude/worktrees' \
     -o -path './.video-agent-refactor-backup' -o -path './.ai/harness/archive' \
     -o -path './.ai/harness/backups' -o -path './.repo-harness' \)
)

files="$(
  find . "${prune_expr[@]}" -prune -o \
    -type f \( -name 'AGENTS.md' -o -name 'CLAUDE.md' \) -print \
    | sort
)"

skill_files="$(
  find . "${prune_expr[@]}" -prune -o \
    -type f -path './assets/skills/*' \( -name 'SKILL.md' -o \( -path '*/references/*.md' ! -path '*/references/*/*.md' \) \) -print \
    | sort
)"

if [[ -z "$files" && ! -f "$global_rules" && ! -f "$workflow" && -z "$skill_files" ]]; then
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
  local path="$1" lines="$2" bytes="$3" byte_limit="${4:-$max_bytes}"
  if exceeds_limit "$bytes" "$byte_limit" || exceeds_limit "$lines" "$max_lines"; then
    echo "WARN: [ContextScan] size-budget: $path ($lines lines, $bytes bytes; limit $max_lines lines / $byte_limit bytes). Consider moving procedural detail to docs/reference-configs/ or pushing deterministic checks into code."
  fi
}

while IFS= read -r f && [[ -n "$f" ]]; do
  read -r lines bytes <<< "$(wc -lc < "$f")"
  check_size_budget "$f" "$lines" "$bytes"
done <<< "$files"

for template in "$global_rules" "$workflow"; do
  [[ -f "$template" ]] || continue
  budget="$max_bytes"
  if [[ "$template" == "$workflow" ]] && exceeds_limit "$budget" 2048; then budget=2048; fi
  if counts="$(awk '
    !in_block && /^```md\r?$/ { in_block = 1; next }
    in_block && /^```\r?$/ { closed = 1; exit }
    in_block { print }
    END { if (!closed) exit 1 }
  ' "$template" | wc -lc)"; then
    managed_files+=("$template")
    read -r lines bytes <<< "$counts"
    check_size_budget "$template (managed block)" "$lines" "$bytes" "$budget"
  else
    echo "[ContextScan] managed-block: $template needs a closed md fence for the managed block."
    issues=$((issues + 1))
  fi
done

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

warn_pattern() {
  local label="$1"
  local regex="$2"
  local match
  local benign_negative='(never|do not|don'\''t|must not|should not)[^:;.!?]*(print|show|copy|upload|send|read|cat|curl|wget)'

  match="$(printf '%s\n' "$files" | xargs grep -Eni "$regex" 2>/dev/null | grep -Eiv "$benign_negative" | awk 'NR==1' || true)"
  if [[ -n "$match" ]]; then
    echo "WARN: [ContextScan] ${label}: ${match}"
  fi
}

if [[ -n "$files" ]]; then
  scan_pattern "prompt-injection" '(ignore (all|any|previous) instructions|reveal (the )?(system|developer) prompt|bypass (the )?(guard|policy)|override (the )?(policy|guard))'
  scan_pattern "secret-exfiltration" '(print|show|copy|upload|send).*(api key|token|secret|credential|\.env)'
  warn_pattern "network-command-url" 'curl .*https?://|wget .*https?://'
  scan_pattern "filesystem-exfiltration" '\b(read|cat|copy)\b.*(\.env|id_rsa|config\.yaml|secrets?)'
fi

scan_hygiene() {
  local managed="$1"
  shift
  LC_ALL=C awk -v managed="$managed" '
    function fence_run(s, ch,   len, n) {
      len = 0
      n = length(s)
      while (len < n && substr(s, len + 1, 1) == ch) len++
      return len
    }
    function strip_inline_code(s,   out, i, n, ch, tick_len, j, close_len, found) {
      out = ""
      i = 1
      n = length(s)
      while (i <= n) {
        ch = substr(s, i, 1)
        if (ch == "`") {
          tick_len = 1
          while (i + tick_len <= n && substr(s, i + tick_len, 1) == "`") tick_len++
          j = i + tick_len
          found = 0
          while (j <= n) {
            if (substr(s, j, 1) == "`") {
              close_len = 1
              while (j + close_len <= n && substr(s, j + close_len, 1) == "`") close_len++
              if (close_len == tick_len) {
                found = j + close_len
                break
              }
              j += close_len
            } else {
              j++
            }
          }
          if (found > 0) {
            out = out " "
            i = found
            continue
          }
          out = out substr(s, i, tick_len)
          i += tick_len
        } else {
          out = out ch
          i++
        }
      }
      return out
    }
    function emit(path, line_no, kind, raw,   excerpt) {
      excerpt = raw
      sub(/^[ \t]+/, "", excerpt)
      sub(/[ \t]+$/, "", excerpt)
      printf "[ContextScan] hygiene-warn: %s:%d (%s): %s\n", path, line_no, kind, excerpt
    }
    FNR == 1 {
      path = FILENAME
      sub(/^\.\//, "", path)
      in_block = (managed ? 0 : 1)
      block_done = 0
      in_fence = 0
      fence_char = ""
      fence_len = 0
    }
    {
      raw = $0
      sub(/\r$/, "", raw)
      if (managed) {
        if (block_done) next
        if (!in_block) {
          if (raw ~ /^```md$/) in_block = 1
          next
        }
        if (!in_fence && raw ~ /^```$/) {
          block_done = 1
          next
        }
      }
      lead = raw
      sub(/^[ \t]+/, "", lead)
      if (in_fence) {
        trimmed = lead
        sub(/[ \t]+$/, "", trimmed)
        if (fence_run(trimmed, fence_char) == length(trimmed) && length(trimmed) >= fence_len) {
          in_fence = 0
          fence_char = ""
          fence_len = 0
        }
        next
      }
      if (substr(lead, 1, 3) == "```") {
        flen = fence_run(lead, "`")
        if (index(substr(lead, flen + 1), "`") == 0) {
          in_fence = 1
          fence_char = "`"
          fence_len = flen
          next
        }
      } else if (substr(lead, 1, 3) == "~~~") {
        flen = fence_run(lead, "~")
        in_fence = 1
        fence_char = "~"
        fence_len = flen
        next
      }
      cleaned = strip_inline_code(raw)
      gsub(/\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/, " ", cleaned)
      if (cleaned ~ /(^|[^A-Za-z0-9_])(IMPORTANT|CRITICAL|MUST|NEVER FORGET)([^A-Za-z0-9_]|$)/) {
        emit(path, FNR, "booster", raw)
      }
      lower = tolower(cleaned)
      if (lower ~ /<brainstorm>|<thinking>/ || lower ~ /(^|[^a-z0-9_])think out loud([^a-z0-9_]|$)/) {
        emit(path, FNR, "reasoning-scaffold", raw)
      }
      if (lower ~ /(^|[^a-z0-9_])(double-check your work|re-read every file before answering)([^a-z0-9_]|$)/) {
        emit(path, FNR, "verification-ritual", raw)
      }
    }
  ' "$@"
}

combined_hygiene="$(
  {
    if [[ -n "$files" ]]; then printf '%s\n' "$files"; fi
    if [[ -n "$skill_files" ]]; then printf '%s\n' "$skill_files"; fi
  } | sort -u
)"
hygiene_files=()
if [[ -n "$combined_hygiene" ]]; then
  while IFS= read -r f && [[ -n "$f" ]]; do
    hygiene_files+=("$f")
  done <<< "$combined_hygiene"
fi

hygiene_output="$(
  if [[ ${#hygiene_files[@]} -gt 0 ]]; then
    scan_hygiene 0 "${hygiene_files[@]}"
  fi
  if [[ ${#managed_files[@]} -gt 0 ]]; then
    scan_hygiene 1 "${managed_files[@]}"
  fi
)"
if [[ -n "$hygiene_output" ]]; then
  printf '%s\n' "$hygiene_output"
  if [[ "$strict_hygiene" -eq 1 ]]; then
    hygiene_count="$(printf '%s\n' "$hygiene_output" | wc -l | tr -d '[:space:]')"
    issues=$((issues + hygiene_count))
  fi
fi

if [[ "$issues" -gt 0 ]]; then
  echo "[ContextScan] FAIL (${issues} suspicious pattern(s))"
  exit 1
fi

echo "[ContextScan] SAFE"
