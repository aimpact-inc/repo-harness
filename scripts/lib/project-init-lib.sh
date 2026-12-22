#!/bin/bash
# Shared install helpers for repo-harness scaffolding scripts.

PI_EXTERNAL_TOOLING_HOSTS_DEFAULT=$(cat <<'EOF_EXTERNAL_TOOLING_HOSTS'
[
  "claude-code",
  "codex"
]
EOF_EXTERNAL_TOOLING_HOSTS
)

pi_print_codex_hook_trust_notice() {
  echo "Host hook adapters are user-level: run rh install --target both --location global, then trust ~/.codex/hooks.json in Codex Settings."
}

pi_resolve_json_runtime() {
  if command -v node >/dev/null 2>&1; then
    printf 'node'
    return 0
  fi

  if command -v bun >/dev/null 2>&1; then
    printf 'bun'
    return 0
  fi

  if command -v python3 >/dev/null 2>&1; then
    printf 'python3'
    return 0
  fi

  return 1
}

pi_workflow_contract_query_lines() {
  local contract_file="$1"
  local selector="$2"
  local runtime

  if [[ ! -f "$contract_file" ]]; then
    return 1
  fi

  runtime="$(pi_resolve_json_runtime || true)"
  if [[ -z "$runtime" ]]; then
    echo "[warn] no runtime available to read workflow contract: $contract_file" >&2
    return 1
  fi

  case "$runtime" in
    python3)
      "$runtime" - "$contract_file" "$selector" <<'PY_EOF'
import json
import sys

path, selector = sys.argv[1], sys.argv[2]
value = json.load(open(path, "r", encoding="utf-8"))
for part in selector.split("."):
    value = value.get(part) if isinstance(value, dict) else None
if isinstance(value, list):
    for item in value:
        print(item)
elif value is not None:
    print(value)
PY_EOF
      ;;
    *)
      "$runtime" -e '
const fs = require("fs");
const [, filePath, selector] = process.argv;
const parts = selector.split(".");
let value = JSON.parse(fs.readFileSync(filePath, "utf8"));
for (const part of parts) {
  value = value && typeof value === "object" ? value[part] : undefined;
}
if (Array.isArray(value)) {
  for (const item of value) {
    console.log(item);
  }
} else if (value !== undefined && value !== null) {
  console.log(value);
}
' "$contract_file" "$selector"
      ;;
  esac
}

pi_env_value() {
  local name="$1"
  local default_value="${2:-}"
  local value

  value="${!name-}"
  if [[ -n "$value" ]]; then
    printf '%s' "$value"
    return 0
  fi

  printf '%s' "$default_value"
}

pi_external_tooling_defaults_summary() {
  cat <<'EOF_EXTERNAL_TOOLING_DEFAULTS'
- Hosts: claude-code, codex
- Mode: agent-readiness-required
- Detection: init-migrate
- Auto-actions: never install, upgrade, serve, sync, or enable MCP automatically
EOF_EXTERNAL_TOOLING_DEFAULTS
}

pi_resolve_external_tooling_detector() {
  local repo_dir="$1"
  local fallback_script="${2:-}"

  if [[ -n "$fallback_script" && -f "$fallback_script" ]]; then
    printf '%s' "$fallback_script"
    return 0
  fi

  return 1
}

pi_print_external_tooling_report() {
  local repo_dir="$1"
  local mode="${2:-apply}"
  local fallback_script="${3:-}"
  local detector
  local output

  echo "--- External Tooling ---"
  pi_external_tooling_defaults_summary

  detector="$(pi_resolve_external_tooling_detector "$repo_dir" "$fallback_script" || true)"
  if [[ -z "$detector" ]]; then
    echo "- Advisory detector: unavailable"
    return 0
  fi

  local detector_args=(--host both)
  local check_tooling_updates="${REPO_HARNESS_CHECK_TOOLING_UPDATES:-0}"
  if [[ "$check_tooling_updates" == "1" ]]; then
    detector_args+=(--check-updates)
  fi

  if output="$(cd "$repo_dir" && bash "$detector" "${detector_args[@]}" 2>&1)"; then
    if [[ "$mode" == "apply" ]]; then
      echo "- Advisory report:"
    else
      echo "- Advisory report (dry-run snapshot):"
    fi
    printf '%s\n' "$output" | sed 's/^/  /'
    return 0
  fi

  echo "- Advisory report: detector failed (non-fatal)"
  printf '%s\n' "$output" | sed 's/^/  /'
}

pi_maybe_install_agent_fleet() {
  local repo_dir="$1"
  local mode="${2:-apply}"
  local fallback_script="${3:-}"
  local policy_file="$repo_dir/.ai/harness/policy.json"
  local raw_install_mode
  local installer
  local install_output

  if [[ ! -f "$policy_file" ]]; then
    echo "- Agent fleet: no .ai/harness/policy.json found; run 'rh run install-agent-fleet' to install the managed agent fleet manually."
    return 0
  fi

  raw_install_mode="$(pi_workflow_contract_query_lines "$policy_file" "external_tooling.agent_fleet.install_mode" 2>/dev/null || true)"

  if [[ "$raw_install_mode" != "auto-install-on-init" ]]; then
    echo "- Agent fleet: install_mode=${raw_install_mode:-advisory}; run 'rh run install-agent-fleet' to install the managed agent fleet."
    return 0
  fi

  if [[ "$mode" != "apply" ]]; then
    echo "- Agent fleet: install_mode=auto-install-on-init, but dry-run never writes to the global agent fleet directories; run 'rh run install-agent-fleet' after applying."
    return 0
  fi

  installer="$(pi_resolve_external_tooling_detector "$repo_dir" "$fallback_script" || true)"
  if [[ -z "$installer" ]]; then
    echo "- Agent fleet: install_mode=auto-install-on-init, but the installer script could not be resolved; run 'rh run install-agent-fleet' manually."
    return 0
  fi

  echo "- Agent fleet: install_mode=auto-install-on-init; installing managed agents via $installer"
  if install_output="$(bash "$installer" 2>&1)"; then
    printf '%s\n' "$install_output" | sed 's/^/  /'
    return 0
  fi

  echo "[warn] Agent fleet install failed (non-fatal); run 'rh run install-agent-fleet' manually." >&2
  printf '%s\n' "$install_output" | sed 's/^/  /'
}
