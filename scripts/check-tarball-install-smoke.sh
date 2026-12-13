#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PACKAGE_NAME="$(bun -e 'const pkg = await Bun.file("package.json").json(); console.log(pkg.name)')"
PACKAGE_VERSION="$(bun -e 'const pkg = await Bun.file("package.json").json(); console.log(pkg.version)')"
# Use the same native /tmp root as the nested Node/Bun isolation policy.
# Git Bash maps /tmp elsewhere on Windows.
TMP_DIR="$(bun -e 'const fs = require("node:fs"); const path = require("node:path"); const root = path.resolve("/tmp"); fs.mkdirSync(root, { recursive: true }); console.log(fs.mkdtempSync(path.join(fs.realpathSync(root), "rh-tarball-smoke.")).replaceAll("\\", "/"));')"
OPERATOR_PID=""
# Every step runs with a temporary HOME and harness home. The smoke must not
# register its temporary repositories in the real ~/.repo-harness registry.
SMOKE_HOME="$TMP_DIR/home"
mkdir -p "$SMOKE_HOME"
# Keep the registry beside HOME: the nested test runner rejects registries
# below its caller HOME, even when that HOME is temporary.
export HOME="$SMOKE_HOME" REPO_HARNESS_HOME="$TMP_DIR/registry"
# Use Pi settings under $SMOKE_HOME/.pi/agent instead of the caller's Pi config.
unset PI_CODING_AGENT_DIR
# An hc call can start a herdr-core process that outlives the smoke. Forward
# only `hc --skill` to the real binary for the Antigravity skill check; refuse
# every other call without starting a core.
HC_STUB_BIN="$TMP_DIR/hc-stub-bin"
mkdir -p "$HC_STUB_BIN"
REAL_HC="$(type -P hc 2>/dev/null || true)"
if [[ -n "$REAL_HC" && "$REAL_HC" != /* ]]; then
  REAL_HC="$PWD/$REAL_HC"
fi
{
  printf '#!/usr/bin/env bash\n'
  if [[ -n "$REAL_HC" ]]; then
    printf -v REAL_HC_QUOTED '%q' "$REAL_HC"
    printf 'if [[ "$#" -eq 1 && "$1" == "--skill" ]]; then\n'
    printf '  exec -- %s --skill\n' "$REAL_HC_QUOTED"
    printf 'fi\n'
  fi
  printf 'echo "[tarball-smoke] hc is disabled during tarball smoke" >&2\n'
  printf 'exit 1\n'
} >"$HC_STUB_BIN/hc"
chmod +x "$HC_STUB_BIN/hc"
export PATH="$HC_STUB_BIN:$PATH"

cleanup() {
  local exit_code=$?
  if [[ -n "$OPERATOR_PID" ]]; then
    if kill -0 "$OPERATOR_PID" 2>/dev/null; then
      kill -TERM "$OPERATOR_PID" 2>/dev/null || true
      for _ in $(seq 1 100); do
        kill -0 "$OPERATOR_PID" 2>/dev/null || break
        sleep 0.05
      done
      if kill -0 "$OPERATOR_PID" 2>/dev/null; then
        kill -KILL "$OPERATOR_PID" 2>/dev/null || true
      fi
    fi
    wait "$OPERATOR_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_DIR"
  exit "$exit_code"
}
trap cleanup EXIT

PACK_JSON="$TMP_DIR/pack.json"
npm pack --json --pack-destination "$TMP_DIR" >"$PACK_JSON"
TARBALL="$(bun - "$PACK_JSON" <<'JS_EOF'
const [, , path] = process.argv;
const pack = await Bun.file(path).json();
const entry = Array.isArray(pack) ? pack[0] : pack;
console.log(entry.filename);
JS_EOF
)"
TARBALL_PATH="$TMP_DIR/$TARBALL"
APP_DIR="$TMP_DIR/app"
TARGET_REPO="$TMP_DIR/target-repo"

bun - "$PACK_JSON" <<'JS_EOF'
import { listHelperFiles } from './src/effects/runtime/helper-runner';
const [, , path] = process.argv;
const pack = await Bun.file(path).json();
const entry = Array.isArray(pack) ? pack[0] : pack;
const files = new Set((entry.files ?? []).map((file) => file.path));
const readme = await Bun.file('README.md').text();
for (const [image] of readme.matchAll(/docs\/images\/[^\s"'<>)]+/gu)) {
  if (!files.has(image)) throw new Error(`[tarball-smoke] missing README image: ${image}`);
}
if ([...files].some(path => path.startsWith('dist/operator-ui/') || path.startsWith('src/operator-web/'))) {
  console.error('[tarball-smoke] ERROR: package still contains retired operator-web files');
  process.exit(1);
}
console.log(`[tarball-smoke] core unpacked size: ${entry.unpackedSize} bytes`);
// The helper contract covers public and internal commands. The other scripts support
// source detection, installation, shell helpers and benchmark validation.
const scripts = new Set([
  ...listHelperFiles({}).map(name => `scripts/${name}`),
  "scripts/check-ci.sh",
  "scripts/check-managed-runtime.ts",
  "scripts/lib/architecture-plugin.sh",
  "scripts/lib/project-init-lib.sh",
  "scripts/run-harness-profile-benchmark.ts",
  "scripts/skill-surface-select.ts",
  "scripts/sync-codex-installed-copies.sh",
]);
const required = [
  ...scripts,
  "AGENTS.md",
  "CLAUDE.md",
  "src/pi/extension.ts",
  "src/pi/hook-bridge.ts",
  "src/pi/compat.ts",
  "dist/hook-entry.js",
  "src/cli/hook/handler-registry.ts",
  "src/cli/hook/route-registry.ts",
  "src/cli/hook/runtime.ts",
  "SKILL.md",
  "assets/skill-commands/repo-harness-check/SKILL.md",
  "assets/skills/repo-harness-cloud-bridge/SKILL.md",
  "assets/templates/helpers/capability-resolver.ts",
  "interfaces/effective-state-v2.ts",
  "interfaces/types.ts",
  "src/core/evidence/verification-plan.ts",
  "src/effects/evidence/verification-execution.ts",
  "assets/operator/windows-job-controller.ps1",
  "src/effects/review-runner/task-oar-host.ts",
];
const retired = [
  "assets/initializer-question-pack.v1.json",
  "assets/initializer-question-pack.v1.schema.json",
  "assets/initializer-question-pack.v3.schema.json",
  "src/effects/operator/task-message-process.ts",
  "src/effects/fleet/task-message-request.ts",
  "src/core/adoption/workflow-contract-plan.ts",
  "assets/hooks/run-hook.sh",
  "assets/hooks/lib/workflow-state.sh",
  "scripts/factor-lab-new.sh",
  "scripts/factor-lab-promote.sh",
  "scripts/factor-lab-reject.sh",
  "scripts/factor-lab-check.sh",
  "scripts/heartbeat-triage.sh",
  "assets/reference-configs/heartbeat-triage.md",
];
const missing = required.filter((file) => !files.has(file));
const leaked = [...files].filter(file => file.startsWith("scripts/") ? !scripts.has(file) : retired.includes(file));
const aiHooks = [...files].filter((file) => file.startsWith(".ai/hooks/"));
if (missing.length > 0 || leaked.length > 0 || aiHooks.length > 0) {
  if (missing.length > 0) {
    console.error(`[tarball-smoke] ERROR: package is missing runtime files: ${missing.join(", ")}`);
  }
  if (leaked.length > 0) {
    console.error(`[tarball-smoke] ERROR: package contains unexpected scripts or retired files: ${leaked.join(", ")}`);
  }
  if (aiHooks.length > 0) {
    console.error(`[tarball-smoke] ERROR: package should not depend on .ai/hooks assets: ${aiHooks.join(", ")}`);
  }
  process.exit(1);
}
JS_EOF

mkdir -p "$APP_DIR" "$TARGET_REPO"
git -C "$TARGET_REPO" init -q -b main

cd "$APP_DIR"
bun init -y >/dev/null
bun add "$TARBALL_PATH" >/dev/null

CLI="$APP_DIR/node_modules/.bin/rh"
HOOK="$APP_DIR/node_modules/.bin/repo-harness-hook"
# This smoke verifies the installed package runtime even when the operator shell
# is configured to route development CLIs to another source checkout.
unset REPO_HARNESS_SOURCE_ROOT
OPERATOR_HOME="$TMP_DIR/operator-home"
OPERATOR_REGISTRY="$OPERATOR_HOME/.repo-harness"
OPERATOR_STDOUT="$TMP_DIR/operator-stdout.log"
OPERATOR_STDERR="$TMP_DIR/operator-stderr.log"
OPERATOR_URL=""
OPERATOR_HANDSHAKE=""

start_operator_smoke() {
  mkdir -p "$OPERATOR_HOME"
  (
    cd "$APP_DIR"
    exec env HOME="$OPERATOR_HOME" REPO_HARNESS_HOME="$OPERATOR_REGISTRY" \
      "$CLI" operator serve --host 127.0.0.1 --port 0
  ) >"$OPERATOR_STDOUT" 2>"$OPERATOR_STDERR" &
  OPERATOR_PID=$!

  for _ in $(seq 1 100); do
    OPERATOR_HANDSHAKE="$(head -n 1 "$OPERATOR_STDOUT" 2>/dev/null || true)"
    if [[ -n "$OPERATOR_HANDSHAKE" ]]; then
      OPERATOR_URL="$(bun - "$OPERATOR_HANDSHAKE" 2>/dev/null <<'JS_EOF' || true
const [, , raw] = process.argv;
const parsed = JSON.parse(raw);
if (
  parsed?.protocol !== 4
  || typeof parsed?.url !== 'string'
  || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(parsed.url)
  || typeof parsed?.write_token !== 'string'
  || parsed.write_token.length === 0
) {
  process.exit(1);
}
console.log(parsed.url);
JS_EOF
)"
    fi
    if [[ -n "$OPERATOR_URL" ]] && bun - "$OPERATOR_URL/healthz" >/dev/null 2>&1 <<'JS_EOF'
const [, , url] = process.argv;
try {
  const response = await fetch(url);
  if (!response.ok) process.exit(1);
} catch {
  process.exit(1);
}
JS_EOF
    then
      return 0
    fi
    if ! kill -0 "$OPERATOR_PID" 2>/dev/null; then
      echo "[tarball-smoke] ERROR: packaged operator server exited before readiness" >&2
      cat "$OPERATOR_STDOUT" >&2 || true
      cat "$OPERATOR_STDERR" >&2 || true
      return 1
    fi
    sleep 0.05
  done

  echo "[tarball-smoke] ERROR: packaged operator server did not become ready" >&2
  cat "$OPERATOR_STDOUT" >&2 || true
  cat "$OPERATOR_STDERR" >&2 || true
  return 1
}

assert_operator_runtime() {
  bun - "$OPERATOR_URL" "$OPERATOR_HOME" "$OPERATOR_REGISTRY" "$PACKAGE_VERSION" <<'JS_EOF'
const [, , baseUrl, isolatedHome, registryHome, packageVersion] = process.argv;
const fail = (message) => {
  console.error(`[tarball-smoke] ERROR: ${message}`);
  process.exit(1);
};
const health = await fetch(`${baseUrl}/healthz`);
if (!health.ok) fail(`/healthz returned ${health.status}`);
const healthBody = await health.json();
// Compare with the installed package's own constants, so a protocol bump cannot fail here on a stale literal.
const { OPERATOR_SERVER_PROTOCOL, OPERATOR_SERVICE_NAME } = await import(`${process.cwd()}/node_modules/repo-harness/src/effects/operator/server.ts`);
if (healthBody?.ok !== true || healthBody?.service !== OPERATOR_SERVICE_NAME || healthBody?.protocol !== OPERATOR_SERVER_PROTOCOL || healthBody?.version !== packageVersion) {
  fail('/healthz did not return the operator health contract');
}
const page = await fetch(`${baseUrl}/`);
if (page.status !== 404) fail(`expected retired root HTML route / to return 404 JSON, got ${page.status}`);
const pageBody = await page.json();
if (pageBody?.error?.code !== 'not_found') fail(`expected / refusal code not_found, got ${JSON.stringify(pageBody)}`);
// Register one repository with the installed package, so the path check below reads a real row.
const { mkdirSync } = await import('node:fs');
const smokeRepo = `${isolatedHome}/smoke-repo`;
mkdirSync(smokeRepo, { recursive: true });
const { registerRepoHarnessRepo } = await import(`${process.cwd()}/node_modules/repo-harness/src/effects/repo-registry.ts`);
const registration = registerRepoHarnessRepo(smokeRepo, 'manual', { env: { HOME: isolatedHome, REPO_HARNESS_HOME: registryHome }, requireAdopted: false });
if (!registration.registered) fail(`could not register the smoke repository: ${registration.reason}`);
const listed = await fetch(`${baseUrl}/api/v1/repositories`);
if (!listed.ok) fail(`operator repository list returned ${listed.status}`);
const payload = await listed.json();
// Decode with the installed package's own decoder, so a protocol bump cannot pass here with a stale literal.
const { decodeOperatorRepositories } = await import(`${process.cwd()}/node_modules/repo-harness/src/core/operator/repositories.ts`);
const list = decodeOperatorRepositories(payload);
if (list.repositories.length !== 1 || list.repositories[0].display_name !== 'smoke-repo') fail('operator repository list did not show the registered repository');
if (JSON.stringify(payload).includes(isolatedHome)) fail('operator repository list exposed a local path');
JS_EOF
}

stop_operator_smoke() {
  [[ -n "$OPERATOR_PID" ]] || return 0
  if ! kill -TERM "$OPERATOR_PID" 2>/dev/null; then
    echo "[tarball-smoke] ERROR: packaged operator server was not running before SIGTERM" >&2
    OPERATOR_PID=""
    return 1
  fi
  if wait "$OPERATOR_PID"; then
    OPERATOR_PID=""
    return 0
  else
    local exit_code=$?
    echo "[tarball-smoke] ERROR: packaged operator server did not exit cleanly after SIGTERM" >&2
    OPERATOR_PID=""
    return "$exit_code"
  fi
}

VERSION="$("$CLI" --version)"
if [[ "$VERSION" != "$PACKAGE_VERSION" ]]; then
  echo "[tarball-smoke] ERROR: rh --version returned $VERSION, expected $PACKAGE_VERSION" >&2
  exit 1
fi

# The published-package readback runs with PATH only, and a plain Windows
# shell has no HOME: both entries must start without an account home.
ENV_ONLY_PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin"
ENV_ONLY_VERSION="$(env -i PATH="$ENV_ONLY_PATH" "$CLI" --version)"
if [[ "$ENV_ONLY_VERSION" != "$PACKAGE_VERSION" ]]; then
  echo "[tarball-smoke] ERROR: rh --version without HOME returned $ENV_ONLY_VERSION, expected $PACKAGE_VERSION" >&2
  exit 1
fi
HOOK_ENV_ONLY_STATUS=0
env -i PATH="$ENV_ONLY_PATH" "$HOOK" </dev/null >/dev/null 2>"$TMP_DIR/hook-env-only.err" || HOOK_ENV_ONLY_STATUS=$?
if [[ "$HOOK_ENV_ONLY_STATUS" -ne 2 ]] || ! grep -q '^repo-harness-hook: usage:' "$TMP_DIR/hook-env-only.err"; then
  echo "[tarball-smoke] ERROR: repo-harness-hook without HOME did not reach its usage check (exit $HOOK_ENV_ONLY_STATUS)" >&2
  cat "$TMP_DIR/hook-env-only.err" >&2
  exit 1
fi

if ! "$CLI" operator serve --help >/dev/null; then
  echo "[tarball-smoke] ERROR: packaged operator command is unavailable" >&2
  exit 1
fi

for doc_id in harness-overview agentic-development-flow; do
  if ! "$CLI" docs show "$doc_id" >/dev/null; then
    echo "[tarball-smoke] ERROR: packaged docs registry cannot resolve $doc_id" >&2
    exit 1
  fi
done

(cd "$TARGET_REPO" && "$CLI" status --json >/dev/null)

(cd "$TARGET_REPO" && "$CLI" state resolve --json) >"$TMP_DIR/effective-state.json"
(cd "$TARGET_REPO" && "$HOOK" state-snapshot --json) >"$TMP_DIR/state-snapshot.json"
bun - "$TMP_DIR/effective-state.json" "$TMP_DIR/state-snapshot.json" <<'JS_EOF'
const [, , statePath, snapshotPath] = process.argv;
const state = await Bun.file(statePath).json();
const snapshot = await Bun.file(snapshotPath).json();
if (state.protocol !== 2 || state.kind !== "repo-harness-effective-state") {
  console.error("[tarball-smoke] ERROR: packed CLI state resolver did not return Effective State v2");
  process.exit(1);
}
if (snapshot.protocol !== 1 || snapshot.kind !== "repo-harness-state-snapshot") {
  console.error("[tarball-smoke] ERROR: packed hook did not return StateSnapshot v1");
  process.exit(1);
}
JS_EOF

"$CLI" init --repo "$TARGET_REPO" --dry-run --json >"$TMP_DIR/init-plan.json"
bun - "$TMP_DIR/init-plan.json" <<'JS_EOF'
const [, , path] = process.argv;
const plan = await Bun.file(path).json();
if (plan.protocol !== 1 || plan.command !== "init" || plan.apply !== false) {
  console.error("[tarball-smoke] ERROR: packaged init dry-run did not return protocol v1 plan JSON");
  process.exit(1);
}
JS_EOF

"$CLI" init --repo "$TARGET_REPO" --no-verify --json >"$TMP_DIR/init-apply.json"

git -C "$TARGET_REPO" config user.email "tarball-smoke@example.invalid"
git -C "$TARGET_REPO" config user.name "repo-harness tarball smoke"
cat >>"$TARGET_REPO/.git/info/exclude" <<'EXCLUDE_EOF'
.ai/harness/
.smoke/
EXCLUDE_EOF
git -C "$TARGET_REPO" add .
git -C "$TARGET_REPO" commit -qm "initialize smoke repository"

# Only the external account-home and provider endpoints are synthetic. The
# installed CLI validates the upstream request and writes the real protected
# approval; installed verification then reobserves it through its default loader.
INSTALLED_ROOT="$APP_DIR/node_modules/$PACKAGE_NAME"
ADMISSION_FIXTURE="$TMP_DIR/admission-fixture"
mkdir -p "$TARGET_REPO/.smoke" "$ADMISSION_FIXTURE"
bun "$ROOT/tests/fixtures/tarball-review-admission.ts" "$INSTALLED_ROOT" "$TARGET_REPO" "$SMOKE_HOME" "$ADMISSION_FIXTURE"
export PATH="$ADMISSION_FIXTURE/bin:$PATH"
bun --preload "$ADMISSION_FIXTURE/bootstrap.ts" "$INSTALLED_ROOT/src/cli/index.ts" \
  review admit --repo "$TARGET_REPO" --request "$ADMISSION_FIXTURE/request.json" >"$ADMISSION_FIXTURE/grant.json"
bun - "$ADMISSION_FIXTURE/request.json" "$ADMISSION_FIXTURE/grant.json" >"$ADMISSION_FIXTURE/args.txt" <<'JS_EOF'
const [, , requestPath, grantPath] = process.argv;
const {admission} = await Bun.file(requestPath).json();
const grant = await Bun.file(grantPath).json();
if (grant.revision !== 1 || !/^sha256:[0-9a-f]{64}$/.test(grant.grant_sha256)
  || grant.bot_id !== 'synthetic-smoke-bot' || grant.execution_actor !== admission.actor_id) throw new Error('invalid installed approval result');
for (const [flag, value] of Object.entries({'repository-id':admission.repository_id,'issue-id':admission.issue_id,
  'campaign-id':admission.campaign_id,'grant-sha256':grant.grant_sha256,'policy-sha256':admission.policy.policy_sha256,actor:admission.actor_id})) {
  console.log('--'+flag); console.log(value);
}
JS_EOF
ADMISSION_ARGS=()
while IFS= read -r arg; do ADMISSION_ARGS+=("$arg"); done <"$ADMISSION_FIXTURE/args.txt"
# Invoke the installed helper entrypoint with an explicit test preload so its
# protected store cannot touch the real OS account. Run-dispatcher startup is
# independently checked below; the verification parser and all effects are real.
verification_smoke() {
  bun --preload "$ADMISSION_FIXTURE/bootstrap.ts" "$INSTALLED_ROOT/scripts/verification-plan.ts" \
    "$1" --repo "$TARGET_REPO" "${ADMISSION_ARGS[@]}" "${@:2}"
}
verification_smoke validate >"$TARGET_REPO/.smoke/validate.json"
missing_status=0
verification_smoke evaluate --report-file .smoke/evaluate-missing-report.json >"$TARGET_REPO/.smoke/evaluate-missing.json" || missing_status=$?
if [[ "$missing_status" -ne 1 ]]; then
  echo "[tarball-smoke] ERROR: packaged verification missing evidence returned $missing_status, expected 1" >&2
  exit 1
fi
if [[ -e "$TARGET_REPO/.smoke/execution-count" ]]; then
  echo "[tarball-smoke] ERROR: packaged verification evaluate spawned the declared command" >&2
  exit 1
fi
verification_smoke execute --report-file .smoke/execute-first-report.json >"$TARGET_REPO/.smoke/execute-first.json"
verification_smoke execute --report-file .smoke/execute-reuse-report.json >"$TARGET_REPO/.smoke/execute-reuse.json"
verification_smoke evaluate --report-file .smoke/evaluate-final-report.json >"$TARGET_REPO/.smoke/evaluate-final.json"
bun - "$TARGET_REPO" <<'JS_EOF'
const [, , repo] = process.argv;
const readJson = async (name) => await Bun.file(`${repo}/.smoke/${name}`).json();
const fail = (message) => {
  console.error(`[tarball-smoke] ERROR: ${message}`);
  process.exit(1);
};
const validation = await readJson("validate.json");
const missing = await readJson("evaluate-missing.json");
const first = await readJson("execute-first.json");
const reuse = await readJson("execute-reuse.json");
const finalEvaluation = await readJson("evaluate-final.json");
const counter = (await Bun.file(`${repo}/.smoke/execution-count`).text()).trim().split("\n");
if (validation?.kind !== "verification_plan_validation" || validation?.valid !== true
  || validation?.plan?.checks?.[0]?.id !== "single-count") fail("packaged verification validate returned the wrong plan");
for (const report of [missing, first, reuse, finalEvaluation]) {
  if (report.protocol !== 2 || report.kind !== 'verification_execution_report') fail('installed verification report protocol mismatch');
  for (const key of ['campaign_sha256', 'admission_sha256', 'grant_sha256', 'plan_hash']) {
    if (report.target[key] !== validation[key]) fail(`verification report lost approved ${key}`);
  }
  if ('contract_hash' in report.target) fail('verification report retained retired contract authority');
}
if (missing?.passed !== false || missing?.status !== "missing" || missing?.results?.[0]?.execution !== "missing") {
  fail("packaged verification evaluate did not report missing evidence");
}
if (first?.passed !== true || first?.results?.[0]?.execution !== "executed") {
  fail("packaged verification execute did not record the first execution");
}
if (reuse?.passed !== true || reuse?.results?.[0]?.execution !== "reused"
  || reuse?.results?.[0]?.execution_id !== first?.results?.[0]?.execution_id) {
  fail("packaged verification execute did not reuse the exact successful execution");
}
if (finalEvaluation?.passed !== true || finalEvaluation?.results?.[0]?.execution !== "reused"
  || finalEvaluation?.results?.[0]?.execution_id !== first?.results?.[0]?.execution_id) {
  fail("packaged verification evaluate did not read the existing execution without spawning");
}
if (counter.length !== 1 || counter[0] !== "executed") fail("verification command did not execute exactly once");
JS_EOF
if [[ -n "$(git -C "$TARGET_REPO" status --porcelain)" ]]; then
  echo "[tarball-smoke] ERROR: packaged verification runtime counter, evidence, or reports are not ignored" >&2
  git -C "$TARGET_REPO" status --short >&2
  exit 1
fi

if ! "$CLI" verify --help >/dev/null; then
  echo "[tarball-smoke] ERROR: packaged 'rh verify --help' failed (verify command / helper lookup / bin startup broken)" >&2
  exit 1
fi

mkdir -p "$TARGET_REPO/plans/sprints" "$TARGET_REPO/.ai/harness/sprint"
cat > "$TARGET_REPO/plans/sprints/20991231-2359-tarball-root.sprint.md" <<'SPRINT_EOF'
# Sprint: Tarball Root

> **Status**: Approved
> **Backlog Schema**: 2

## Backlog

| # | ID | Status | Task | Mode | Acceptance | Plan |
|---|----|--------|------|------|------------|------|
| 1 | 1111111111111111111111111111111111111111111111111111111111111111 | [ ] | task-a | inline | packaged helper reads target repo | (pending) |
| 2 | 2222222222222222222222222222222222222222222222222222222222222222 | [ ] | task-b | inline | packaged helper reads target repo | (pending) |
| 3 | 3333333333333333333333333333333333333333333333333333333333333333 | [ ] | task-c | inline | packaged helper reads target repo | (pending) |
| 4 | 4444444444444444444444444444444444444444444444444444444444444444 | [ ] | task-d | inline | packaged helper reads target repo | (pending) |
| 5 | 5555555555555555555555555555555555555555555555555555555555555555 | [ ] | task-e | inline | packaged helper reads target repo | (pending) |
SPRINT_EOF
printf '%s' 'plans/sprints/20991231-2359-tarball-root.sprint.md' > "$TARGET_REPO/.ai/harness/sprint/active-sprint"

(cd "$TARGET_REPO" && printf '{"prompt":"inspect repository state"}\n' | \
  HOOK_REPO_ROOT="$TARGET_REPO" \
  HOOK_HOST="claude" \
  "$HOOK" UserPromptSubmit --route inbox >/dev/null)

STANDALONE_REPO="$TMP_DIR/standalone-capability-repo"
mkdir -p "$STANDALONE_REPO/scripts" "$STANDALONE_REPO/.ai/context" "$STANDALONE_REPO/apps/web"
cp "$APP_DIR/node_modules/repo-harness/assets/templates/helpers/capability-resolver.ts" \
  "$STANDALONE_REPO/scripts/capability-resolver.ts"
cp "$APP_DIR/node_modules/repo-harness/scripts/capability-config.ts" \
  "$STANDALONE_REPO/scripts/capability-config.ts"
cat >"$STANDALONE_REPO/.ai/context/capabilities.json" <<'REGISTRY_EOF'
{
  "version": 1,
  "capabilities": [
    {
      "id": "apps-web",
      "domain": "apps-web",
      "name": "web",
      "prefixes": ["apps/web"],
      "contract_files": {
        "agents": "apps/web/AGENTS.md",
        "claude": "apps/web/CLAUDE.md"
      },
      "architecture_module": "docs/architecture/modules/apps-web/web.md",
      "lsp_profile": "typescript-lsp",
      "verification_hints": ["bun test"]
    }
  ]
}
REGISTRY_EOF
git -C "$STANDALONE_REPO" init -q -b main
(cd "$ROOT" && node node_modules/typescript/bin/tsc \
  --ignoreConfig --noEmit --module Preserve --moduleResolution Bundler \
  --target ES2022 --strict --skipLibCheck --types bun-types \
  "$STANDALONE_REPO/scripts/capability-config.ts" \
  "$STANDALONE_REPO/scripts/capability-resolver.ts")
(cd "$STANDALONE_REPO" && bun scripts/capability-resolver.ts match \
  --path apps/web/index.ts --format json) >"$TMP_DIR/capability-match.json"
bun - "$TMP_DIR/capability-match.json" <<'JS_EOF'
const [, , path] = process.argv;
const result = await Bun.file(path).json();
if (result.capability_id !== "apps-web") {
  console.error("[tarball-smoke] ERROR: standalone capability helper did not resolve packed projection");
  process.exit(1);
}
JS_EOF

# The earlier hook runs have no install state. Here the installed hook reads a
# recorded protocol 4 state and a ledger path record, and must exit 0 with no
# error output. In 0.26.0 that read loaded the package skill-surface catalog in
# the bundle and exited 1 (#1680).
bun - "$INSTALLED_ROOT" "$SMOKE_HOME" <<'JS_EOF'
const [, , installedRoot, home] = process.argv;
const { mkdirSync, realpathSync, writeFileSync } = await import('node:fs');
const { dirname, join } = await import('node:path');
const { version } = await Bun.file(`${installedRoot}/package.json`).json();
const { PLUGIN_IDS } = await import(`${installedRoot}/src/core/skill-surface/plugin-manifest.ts`);
const statePath = join(home, '.repo-harness', 'install-state.json');
const ledgerPath = join(home, '.repo-harness', 'config', 'ledger.json');
const agent = join(realpathSync(home), '.claude', 'agents', 'explorer.md');
mkdirSync(dirname(ledgerPath), { recursive: true });
writeFileSync(statePath, JSON.stringify({ protocol: 5, core: { version }, plugins: PLUGIN_IDS.map((id) => ({ id, version })), selection: 'all',
  transaction_id: 'tarball-smoke', applied_at: new Date().toISOString(), previous: null }));
writeFileSync(ledgerPath, JSON.stringify({ protocol: 3, files: {}, fragments: [], directories: [], retired: [], recovery: [], paths: { [agent]: {
  owner: 'core', host: 'claude', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'file', sha256: `sha256:${'0'.repeat(64)}` } } } }));
JS_EOF
run_recorded_selection_hook() {
  local event="$1" route="$2" payload="$3" status=0
  (cd "$TARGET_REPO" && printf '%s\n' "$payload" | HOOK_HOST="claude" "$HOOK" "$event" --route "$route") \
    >"$TMP_DIR/hook-$event.stdout" 2>"$TMP_DIR/hook-$event.stderr" || status=$?
  if [[ "$status" -ne 0 || -s "$TMP_DIR/hook-$event.stderr" ]]; then
    echo "[tarball-smoke] ERROR: installed repo-harness-hook $event --route $route with a recorded install state returned $status" >&2
    cat "$TMP_DIR/hook-$event.stderr" >&2
    exit 1
  fi
}
run_recorded_selection_hook PreToolUse edit \
  "{\"session_id\":\"tarball-smoke\",\"hook_event_name\":\"PreToolUse\",\"cwd\":\"$TARGET_REPO\",\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$TARGET_REPO/notes.txt\",\"content\":\"x\"}}"
run_recorded_selection_hook Stop default \
  "{\"session_id\":\"tarball-smoke\",\"hook_event_name\":\"Stop\",\"cwd\":\"$TARGET_REPO\",\"stop_hook_active\":false}"

# `operator serve` needs the operator plugin. Its HOME is its own, so it gets a
# copy of the recorded `all` selection.
mkdir -p "$OPERATOR_HOME/.repo-harness"
cp "$SMOKE_HOME/.repo-harness/install-state.json" "$OPERATOR_HOME/.repo-harness/install-state.json"
start_operator_smoke
assert_operator_runtime
stop_operator_smoke

# `mcp serve` needs the mcp plugin, so the MCP steps run on the recorded `all`
# selection. Resolve here: the hook runs above can change the state fields.
(cd "$TARGET_REPO" && "$CLI" state resolve --json) >"$TMP_DIR/effective-state.json"

(cd "$APP_DIR" && bun - "$CLI" "$TARGET_REPO" >"$TMP_DIR/mcp-state.json" <<'JS_EOF'
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [, , cli, repo] = process.argv;
const client = new Client({ name: "repo-harness-tarball-smoke", version: "0" }, { capabilities: {} });
try {
  const transport = new StdioClientTransport({
    command: cli,
    args: ["mcp", "serve", "--repo", repo, "--profile", "planner"],
    cwd: repo,
    stderr: "pipe",
  });
  await client.connect(transport);
  const result = await client.callTool({ name: "summarize_repo_harness_state", arguments: {} });
  const first = result.content?.[0];
  if (!first || first.type !== "text") throw new Error("expected MCP text result");
  console.log(first.text);
} finally {
  await client.close().catch(() => undefined);
}
JS_EOF
)

bun - "$TMP_DIR/effective-state.json" "$TMP_DIR/mcp-state.json" <<'JS_EOF'
const [, , statePath, mcpPath] = process.argv;
const state = await Bun.file(statePath).json();
const mcp = await Bun.file(mcpPath).json();
const fields = [
  "protocol",
  "kind",
  "task_id",
  "phase",
  "state_version",
  "state_revision",
  "workflow_profile",
  "requested_workflow_profile",
  "risk_floor",
  "profile_reasons",
  "blockers",
  "stale_sources",
  "conflicting_sources",
  "next_action",
];
for (const field of fields) {
  if (JSON.stringify(state[field]) !== JSON.stringify(mcp[field])) {
    console.error(`[tarball-smoke] ERROR: MCP state field ${field} diverged from packed CLI`);
    process.exit(1);
  }
}
if (
  Object.hasOwn(mcp, "authoritative_plan") ||
  Object.hasOwn(mcp, "current") ||
  Object.hasOwn(mcp, "current_preview") ||
  Object.hasOwn(mcp, "current_authority") ||
  mcp.status?.profile_authority !== "mcp-policy"
) {
  console.error("[tarball-smoke] ERROR: MCP compact state exposed a retired plan or current projection");
  process.exit(1);
}
JS_EOF

# The selection gates the MCP code in the installed package: the #1833
# require.cache probe, on the `all` state and then on selection [].
MCP_LOAD_PROBE="$TMP_DIR/mcp-load-probe.ts"
cat >"$MCP_LOAD_PROBE" <<'JS_EOF'
process.on("exit", () => process.stderr.write(`mcp-modules:${Object.keys(require.cache).filter((path) => /[\\/]src[\\/]cli[\\/]mcp[\\/]|@modelcontextprotocol[\\/]/.test(path)).length}\n`));
JS_EOF
bun - "$INSTALLED_ROOT" "$SMOKE_HOME" "$TARGET_REPO" "$MCP_LOAD_PROBE" <<'JS_EOF'
const [, , installedRoot, home, repo, probe] = process.argv;
const { readFileSync, writeFileSync } = await import('node:fs');
const { join } = await import('node:path');
const fail = (message) => {
  console.error(`[tarball-smoke] ERROR: ${message}`);
  process.exit(1);
};
const run = (...args) => {
  const result = Bun.spawnSync([process.execPath, '--preload', probe, `${installedRoot}/src/cli/index.ts`, ...args], {
    cwd: repo, stdin: 'ignore', env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
  });
  const stderr = result.stderr.toString();
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr, loaded: Number(/mcp-modules:(\d+)/.exec(stderr)?.[1]) };
};
const serve = ['mcp', 'serve', '--repo', repo, '--profile', 'planner'];
const selected = run(...serve);
if (selected.status !== 0 || !(selected.loaded > 0)) fail(`mcp serve with all returned ${selected.status} and loaded ${selected.loaded} MCP modules`);
const statePath = join(home, '.repo-harness', 'install-state.json');
writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), plugins: [], selection: [] }));
const refused = run(...serve);
if (refused.status !== 1 || refused.stdout !== '' || refused.loaded !== 0) {
  fail(`mcp serve with selection [] returned ${refused.status}, ${refused.stdout.length} stdout bytes and ${refused.loaded} MCP modules`);
}
if (!refused.stderr.includes('install_plugin_unavailable: ') || !refused.stderr.includes('run: rh install --plugins mcp\n')) {
  fail(`mcp serve with selection [] did not print the code and the repair: ${refused.stderr}`);
}
const status = run('status', '--json');
if (status.status !== 0 || status.loaded !== 0) fail(`status --json with selection [] returned ${status.status} and loaded ${status.loaded} MCP modules`);
console.log(`[tarball-smoke] OK: mcp serve loads ${selected.loaded} MCP modules with all, 0 with selection []; status --json loads 0.`);
JS_EOF

# Pi defaults to /bin/bash, which is Bash 3.2 on macOS.
if [[ -x /bin/bash ]] && /bin/bash -c '(( BASH_VERSINFO[0] < 4 ))'; then
  smoke_bash=""
  # End the search list with a colon so each iteration can consume one entry.
  bash_search_path="${PATH-}:/opt/homebrew/bin:/usr/local/bin:"
  while [[ -n "$bash_search_path" ]]; do
    bash_dir="${bash_search_path%%:*}"
    bash_search_path="${bash_search_path#*:}"
    candidate="${bash_dir:-.}/bash"
    if [[ "$candidate" != /* ]]; then
      candidate="$PWD/$candidate"
    fi
    if [[ -f "$candidate" && -x "$candidate" ]] && "$candidate" -c '(( BASH_VERSINFO[0] >= 4 ))'; then
      smoke_bash="$candidate"
      break
    fi
  done
  if [[ -n "$smoke_bash" ]]; then
    mkdir -p "$SMOKE_HOME/.pi/agent"
    bun -e 'console.log(JSON.stringify({ shellPath: process.argv[1] }))' "$smoke_bash" >"$SMOKE_HOME/.pi/agent/settings.json"
  else
    echo "[tarball-smoke] ERROR: Pi needs Bash 4+ on this host. Install Bash 4+ and put it on PATH." >&2
    exit 1
  fi
fi

# Controlled host fixture for `seats argv worker --json` isolation probes (#4101):
# native-first routing refuses when no agent host is detected (#4041), so the
# installed-tarball success probe uses an isolated HOME and PATH stub bin with
# fake Pi+Magpie, herdr-app, and hc executables, never touching the real HOME.
SEATS_FIXTURE_ROOT="$TMP_DIR/seats-host-fixture"
SEATS_FIXTURE_HELPER="$TMP_DIR/seats-host-fixture.mjs"
cat >"$SEATS_FIXTURE_HELPER" <<'JS_EOF'
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const GOOD_PROBE_OUTPUT = 'RESULT[a smile :)\nthen a span `echo INJECTED-BY-BACKTICK`]\n';

export function createSeatsHostFixture(rootDir, repo) {
  const home = join(rootDir, 'home');
  const bin = join(rootDir, 'bin');
  const registry = join(rootDir, 'registry');
  mkdirSync(bin, { recursive: true });
  mkdirSync(registry, { recursive: true });
  mkdirSync(join(home, '.repo-harness'), { recursive: true });
  mkdirSync(join(home, '.pi', 'agent', 'extensions'), { recursive: true });
  mkdirSync(join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness', 'src', 'pi'), { recursive: true });

  const gitBin = Bun.which('git');
  if (gitBin !== null) {
    const gitLink = join(bin, 'git');
    rmSync(gitLink, { force: true });
    symlinkSync(gitBin, gitLink);
  }
  const goodShell = join(home, 'good-shell');
  writeFileSync(goodShell, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(GOOD_PROBE_OUTPUT)});\n`, { mode: 0o755 });
  writeFileSync(join(home, '.pi', 'agent', 'settings.json'), JSON.stringify({ shellPath: goodShell }));
  writeFileSync(join(home, '.pi', 'agent', 'extensions', 'magpie.ts'), '');
  writeFileSync(join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness', 'src', 'pi', 'extension.ts'), '');

  writeFileSync(join(bin, 'pi'), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === 'list') {
  console.log('No packages installed.');
  process.exit(0);
}
if (args === 'auth check --provider zai --json --no-refresh') {
  console.log(JSON.stringify({ status: 'not_ready', provider: 'zai', reason: 'credentials_not_configured' }));
  process.exit(1);
}
process.exit(0);
`, { mode: 0o755 });
  writeFileSync(join(bin, 'herdr-app'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'ls') {
  console.log(JSON.stringify({ spaces: [{ id: 'sp1', name: 'work', folder: ${JSON.stringify(repo)}, tabs: [] }] }));
  process.exit(0);
}
console.log(JSON.stringify({ tab: 'tb1', pane: 'pn1', terminal: 't1', space: 'sp1' }));
`, { mode: 0o755 });
  writeFileSync(join(bin, 'hc'), `#!${process.execPath}
console.log(JSON.stringify({ terminals: [] }));
`, { mode: 0o755 });

  return {
    envFor(baseEnv, statePath) {
      copyFileSync(statePath, join(home, '.repo-harness', 'install-state.json'));
      const {
        CLAUDE_CONFIG_DIR: _c,
        PI_CODING_AGENT_DIR: _p,
        USERPROFILE: _u,
        ZAI_API_KEY: _z,
        OAR_CLAUDE_BIN: _oc,
        OAR_CODEX_BIN: _ox,
        OAR_ANTIGRAVITY_BIN: _oa,
        ...cleanBase
      } = baseEnv;
      return {
        ...cleanBase,
        HOME: home,
        REPO_HARNESS_HOME: registry,
        BUN_INSTALL: join(home, '.bun'),
        PATH: bin,
        ...(gitBin === null ? {} : { REPO_HARNESS_GIT_BIN: gitBin }),
      };
    },
  };
}

export function boundedErrorCode(stderr) {
  for (const line of String(stderr ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const raw = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.code;
      if (typeof raw === 'string' && raw.length > 0) {
        return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
      }
    } catch {}
  }
  return 'unknown';
}

export function assertSeatsWorkerRoute(stdout, fail, label) {
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    fail(`${label} did not print valid JSON`);
  }
  const argv = Array.isArray(parsed?.argv) ? parsed.argv : [];
  const piIndex = argv.indexOf('pi');
  const providerIndex = piIndex >= 0 ? argv.indexOf('--provider', piIndex + 1) : -1;
  const provider = providerIndex >= 0 ? argv[providerIndex + 1] : null;
  if (
    parsed?.source !== 'defaults'
    || parsed?.runtime !== 'pi'
    || provider !== 'magpie'
  ) {
    const source = typeof parsed?.source === 'string' ? parsed.source.slice(0, 32) : null;
    const runtime = typeof parsed?.runtime === 'string' ? parsed.runtime.slice(0, 32) : null;
    const shownProvider = typeof provider === 'string' ? provider.slice(0, 32) : null;
    fail(`${label} resolved unexpected route (${JSON.stringify({ source, runtime, provider: shownProvider })})`);
  }
}
JS_EOF

# The selection gates the Operator code in the installed package. The owner
# paths are the model nodes of capability.runtime-harness.operator; the command
# shells are in the CLI root. The state is selection [] from the MCP step.
OPERATOR_OWNED='[\\/]src[\\/](?:effects[\\/](?:operator|setup|dev-activity)[\\/]|core[\\/](?:operator|setup|dev-activity)[\\/]|effects[\\/]configuration[\\/]agents-configuration\.ts|cli[\\/]commands[\\/](?:(?:operator|worktrees|catch-up)-actions|architecture-thread|setup-(?:snapshot|check-child))\.ts)'
OPERATOR_LOAD_PROBE="$TMP_DIR/operator-load-probe.ts"
cat >"$OPERATOR_LOAD_PROBE" <<JS_EOF
process.on("exit", () => process.stderr.write(\`operator-modules:\${Object.keys(require.cache).filter((path) => /$OPERATOR_OWNED/.test(path)).length}\n\`));
JS_EOF
bun - "$INSTALLED_ROOT" "$SMOKE_HOME" "$TARGET_REPO" "$OPERATOR_LOAD_PROBE" "$OPERATOR_OWNED" "$SEATS_FIXTURE_ROOT" "$SEATS_FIXTURE_HELPER" <<'JS_EOF'
const [, , installedRoot, home, repo, probe, owned, seatsFixtureRoot, seatsFixtureHelper] = process.argv;
const { readFileSync, writeFileSync } = await import('node:fs');
const { join } = await import('node:path');
const { assertSeatsWorkerRoute, boundedErrorCode, createSeatsHostFixture } = await import(seatsFixtureHelper);
const fail = (message) => {
  console.error(`[tarball-smoke] ERROR: ${message}`);
  process.exit(1);
};
const env = { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', HOOK_HOST: 'claude' };
const loadedIn = (stderr) => Number(/operator-modules:(\d+)/.exec(stderr)?.[1]);
const run = (entry, args, stdin = 'ignore', customEnv = env) => {
  const result = Bun.spawnSync([process.execPath, '--preload', probe, `${installedRoot}/${entry}`, ...args], { cwd: repo, stdin, env: customEnv });
  const stderr = result.stderr.toString();
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr, loaded: loadedIn(stderr) };
};
const cli = (...args) => run('src/cli/index.ts', args);
const hook = (event, route, payload) => run('src/cli/hook-entry.ts', [event, '--route', route], new TextEncoder().encode(JSON.stringify({ session_id: 'tarball-smoke', hook_event_name: event, cwd: repo, ...payload })));
const statePath = join(home, '.repo-harness', 'install-state.json');
const seatsFixture = createSeatsHostFixture(seatsFixtureRoot, repo);

const serve = ['operator', 'serve', '--host', '127.0.0.1', '--port', '0'];
const refused = cli(...serve);
if (refused.status !== 1 || refused.stdout !== '' || refused.loaded !== 0) {
  fail(`operator serve with selection [] returned ${refused.status}, ${refused.stdout.length} stdout bytes and ${refused.loaded} Operator modules`);
}
if (!refused.stderr.includes('install_plugin_unavailable: ') || !refused.stderr.includes('run: rh install --plugins operator\n')) {
  fail(`operator serve with selection [] did not print the code and the repair: ${refused.stderr}`);
}
const seatsWorker = run('src/cli/index.ts', ['seats', 'argv', 'worker', '--json'], 'ignore', seatsFixture.envFor(env, statePath));
if (seatsWorker.status !== 0 || seatsWorker.loaded !== 0) {
  const suffix = seatsWorker.status !== 0 ? ` (error: ${boundedErrorCode(seatsWorker.stderr)})` : '';
  fail(`seats argv worker --json with selection [] returned ${seatsWorker.status}${suffix} and loaded ${seatsWorker.loaded} Operator modules`);
}
assertSeatsWorkerRoute(seatsWorker.stdout, fail, 'seats argv worker --json with selection []');
const core = [
  ['status --json', cli('status', '--json')],
  ['quota --json', cli('quota', '--json')],
  ['hook PreToolUse edit', hook('PreToolUse', 'edit', { tool_name: 'Write', tool_input: { file_path: `${repo}/notes.txt`, content: 'x' } })],
  ['hook Stop default', hook('Stop', 'default', { stop_hook_active: false })],
];
for (const [name, result] of core) {
  if (result.status !== 0 || result.loaded !== 0) {
    const suffix = result.status !== 0 ? ` (error: ${boundedErrorCode(result.stderr)})` : '';
    fail(`${name} with selection [] returned ${result.status}${suffix} and loaded ${result.loaded} Operator modules`);
  }
}
// The hook bin is one bundle, so require.cache cannot count inside it. Its module comments can.
const bundleModules = readFileSync(`${installedRoot}/dist/hook-entry.js`, 'utf8').split('\n').filter((line) => line.startsWith('// src/'));
if (bundleModules.length === 0) fail('dist/hook-entry.js has no module comments, so the owner check proves nothing');
const ownedPath = new RegExp(owned);
const bundled = bundleModules.filter((line) => ownedPath.test(`/${line.slice(3)}`));
if (bundled.length !== 0) fail(`dist/hook-entry.js bundles Operator modules: ${bundled.join(', ')}`);

const state = JSON.parse(readFileSync(statePath, 'utf8'));
const { PLUGIN_IDS } = await import(`${installedRoot}/src/core/skill-surface/plugin-manifest.ts`);
writeFileSync(statePath, JSON.stringify({ ...state, plugins: PLUGIN_IDS.map((id) => ({ id, version: state.core.version })), selection: 'all' }));
const server = Bun.spawn([process.execPath, '--preload', probe, `${installedRoot}/src/cli/index.ts`, ...serve], { cwd: repo, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env });
const reader = server.stdout.getReader();
const deadline = setTimeout(() => server.kill('SIGKILL'), 60_000);
const line = (await reader.read()).value;
const raw = line === undefined ? '' : new TextDecoder().decode(line).trim();
let url = '';
try {
  const parsed = JSON.parse(raw);
  if (parsed?.protocol === 4 && typeof parsed?.write_token === 'string' && parsed.write_token.length > 0 && typeof parsed?.url === 'string') {
    url = parsed.url;
  }
} catch {
  url = '';
}
const health = /^http:\/\/127\.0\.0\.1:\d+$/.test(url) ? await fetch(`${url}/healthz`) : null;
server.kill('SIGTERM');
const stderr = await new Response(server.stderr).text();
const exit = await server.exited;
clearTimeout(deadline);
if (health?.ok !== true) fail(`operator serve with all did not answer /healthz: ${raw} ${stderr}`);
const selected = loadedIn(stderr);
if (exit !== 0 || !(selected > 0)) fail(`operator serve with all returned ${exit} and loaded ${selected} Operator modules`);
console.log(`[tarball-smoke] OK: operator serve loads ${selected} Operator modules with all and serves; with selection [] it refuses, and status, seats, quota and hook routes load 0; the hook bundle of ${bundleModules.length} modules holds 0.`);
JS_EOF

# peer-runtime owns the action bodies, review-runner and the terminal paths
# in task-agent-host's model. Core command shells and runtime closeout stay out.
PEER_OWNED='[\\/]src[\\/](?:effects[\\/](?:review-runner[\\/]|terminal[\\/](?:task-session|task-runtime-observation|native-task-session|herdr-notify-install|notify-relay)\.ts)|cli[\\/]commands[\\/](?:herdr|events)-actions\.ts)|[\\/]@botiverse[\\/]oar[\\/]|[\\/]assets[\\/]herdr[\\/]'
PEER_LOAD_PROBE="$TMP_DIR/peer-load-probe.ts"
cat >"$PEER_LOAD_PROBE" <<JS_EOF
process.on("exit", () => process.stderr.write(\`peer-modules:\${Object.keys(require.cache).filter((path) => /$PEER_OWNED/.test(path)).length}\n\`));
JS_EOF
bun - "$INSTALLED_ROOT" "$SMOKE_HOME" "$TARGET_REPO" "$PEER_LOAD_PROBE" "$PEER_OWNED" "$SEATS_FIXTURE_ROOT" "$SEATS_FIXTURE_HELPER" <<'JS_EOF'
const [, , installedRoot, home, repo, probe, owned, seatsFixtureRoot, seatsFixtureHelper] = process.argv;
const { readFileSync, writeFileSync } = await import('node:fs');
const { join } = await import('node:path');
const { assertSeatsWorkerRoute, boundedErrorCode, createSeatsHostFixture } = await import(seatsFixtureHelper);
const fail = (message) => { console.error(`[tarball-smoke] ERROR: ${message}`); process.exit(1); };
const env = { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', HOOK_HOST: 'claude' };
const run = (entry, args, stdin = 'ignore', host = 'claude', customEnv = env) => {
  const result = Bun.spawnSync([process.execPath, '--preload', probe, `${installedRoot}/${entry}`, ...args], { cwd: repo, stdin, env: { ...customEnv, HOOK_HOST: host } });
  const stderr = result.stderr.toString();
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr, loaded: Number(/peer-modules:(\d+)/.exec(stderr)?.[1]) };
};
const cli = (...args) => run('src/cli/index.ts', args);
const seatsFixture = createSeatsHostFixture(seatsFixtureRoot, repo);
// The preceding Operator proof left an all selection. No notify config exists.
const selected = cli('herdr', 'notify', 'start');
if (!(selected.loaded > 0) || selected.stderr.includes('install_plugin_unavailable: ')) fail(`selected notify did not load its body: ${selected.stderr}`);
const statePath = join(home, '.repo-harness', 'install-state.json');
const state = JSON.parse(readFileSync(statePath, 'utf8'));
writeFileSync(statePath, JSON.stringify({ ...state, plugins: [], selection: [] }));
const selectors = ['--repository-id', 'R', '--issue-id', 'I', '--campaign-id', 'C', '--grant-sha256', `sha256:${'1'.repeat(64)}`, '--policy-sha256', `sha256:${'2'.repeat(64)}`, '--actor', 'U'];
for (const args of [['review', 'status', ...selectors], ['herdr', 'notify', 'start'], ['events', 'install']]) {
  const result = cli(...args);
  if (result.status !== 1 || result.stdout !== '' || result.loaded !== 0
    || !result.stderr.includes('install_plugin_unavailable: ') || !result.stderr.includes('run: rh install --plugins peer-runtime\n')) {
    fail(`${args.join(' ')} did not refuse before loading: ${JSON.stringify(result)}`);
  }
}
const seatsWorker = run('src/cli/index.ts', ['seats', 'argv', 'worker', '--json'], 'ignore', 'claude', seatsFixture.envFor(env, statePath));
if (seatsWorker.status !== 0 || seatsWorker.loaded !== 0) {
  const suffix = seatsWorker.status !== 0 ? ` (error: ${boundedErrorCode(seatsWorker.stderr)})` : '';
  fail(`seats argv worker --json with selection [] returned ${seatsWorker.status}${suffix} and loaded ${seatsWorker.loaded} peer-runtime modules`);
}
assertSeatsWorkerRoute(seatsWorker.stdout, fail, 'seats argv worker --json with selection []');
const core = [
  ['status', cli('status', '--json')], ['doctor', cli('doctor', '--json')],
  ['worktree runtime cleanup', run('scripts/contract-worktree-runtime.ts', ['cleanup', '--repo', repo, '--worktree', repo])],
];
const { ROUTES } = await import(`${installedRoot}/src/cli/hook/route-registry.ts`);
for (const route of ROUTES) {
  const payload = { session_id: 'tarball-peer-gate', hook_event_name: route.event, cwd: repo, stop_hook_active: false,
    tool_name: route.routeId === 'bash' ? 'Bash' : route.routeId === 'subagent' ? 'Agent' : 'Write',
    tool_input: route.routeId === 'bash' ? { command: 'pwd' }
      : route.routeId === 'edit' ? { file_path: `${repo}/notes.txt`, content: 'x' }
      : route.routeId === 'subagent' ? { prompt: 'Inspect the repository without changes.' } : {} };
  core.push([`hook ${route.event} ${route.routeId}`, run('src/cli/hook-entry.ts', [route.event, '--route', route.routeId], new TextEncoder().encode(JSON.stringify(payload)), route.hosts?.[0] ?? 'claude')]);
}
for (const [name, result] of core) {
  // Doctor may report missing host tools; its module-load boundary still holds.
  if (result.loaded !== 0 || (name !== 'doctor' && result.status !== 0) || (name === 'doctor' && ![0, 1].includes(result.status))) fail(`${name} loaded peer-runtime or failed: ${JSON.stringify(result)}`);
}
const bundleModules = readFileSync(`${installedRoot}/dist/hook-entry.js`, 'utf8').split('\n').filter(line => line.startsWith('// '));
if (!bundleModules.some(line => line.startsWith('// src/'))) fail('hook bundle has no source module comments');
const bundled = bundleModules.filter(line => new RegExp(owned).test(`/${line.slice(3)}`));
if (bundled.length) fail(`hook bundle contains peer-runtime: ${bundled.join(', ')}`);
writeFileSync(statePath, JSON.stringify({ ...state, plugins: [], selection: 'all' }));
const repair = cli('herdr', 'notify', 'start');
if (repair.status !== 1 || repair.stdout !== '' || repair.loaded !== 0 || !repair.stderr.includes('run: rh update\n')) fail(`all repair changed the selection: ${repair.stderr}`);
writeFileSync(statePath, JSON.stringify(state));
console.log(`[tarball-smoke] OK: peer-runtime loads ${selected.loaded} modules when selected; refusals, core commands, hook routes and hook bundle load 0.`);
JS_EOF

# The cloud profile is a Linux agent container (for example Claude Code on the
# web): no Herdr. The hc stub fails every call except --skill, so an hc
# download or seat probe fails this case.
if [[ "$(bun -p 'process.platform')" == linux ]]; then
  (
    export HOME="$SMOKE_HOME/cloud" BUN_INSTALL="$TMP_DIR/cloud-bun" TMPDIR="$TMP_DIR/cloud-tmp"
    # OAR can hoist an older optional Pi into the tarball app. Expose only
    # the checkout's locked Pi host ahead of it. Keep rh and hooks in the app.
    mkdir -p "$HOME" "$TMPDIR" "$BUN_INSTALL/install/global/node_modules" "$TMP_DIR/cloud-pi-bin"
    test -x "$ROOT/node_modules/.bin/pi"
    ln -s "$ROOT/node_modules/.bin/pi" "$TMP_DIR/cloud-pi-bin/pi"
    export PATH="$TMP_DIR/cloud-pi-bin:$APP_DIR/node_modules/.bin:$PATH"
    # Doctor resolves the installed skill sources through the global package from the same tarball.
    ln -s "$INSTALLED_ROOT" "$BUN_INSTALL/install/global/node_modules/$PACKAGE_NAME"
    cd "$TARGET_REPO"
    "$CLI" install --target claude --profile cloud --no-cli --no-external-skills --report-language en >"$TMP_DIR/cloud-install.log"
    "$CLI" doctor --json >"$TMP_DIR/cloud-doctor.json" || true
    set +e
    "$CLI" board dispatch --parent 1 2>"$TMP_DIR/cloud-dispatch.err"
    dispatch_status=$?
    set -e
    bun - "$HOME" "$TMP_DIR" "$dispatch_status" <<'JS_EOF'
import { join } from 'node:path';

const [, , home, tmp, dispatchStatus] = process.argv;
const state = await Bun.file(join(home, '.repo-harness', 'install-state.json')).json();
if (state.profile !== 'cloud' || JSON.stringify(state.selection) !== '["architecture","product"]') {
  throw new Error(`cloud install recorded ${JSON.stringify({ profile: state.profile, selection: state.selection })}`);
}
const log = await Bun.file(join(tmp, 'cloud-install.log')).text();
if (!log.includes('[runtime] skipped: ensure herdr-core (hc) - remote-only')) throw new Error(`cloud install did not skip hc:\n${log}`);
if (await Bun.file(join(home, '.claude', 'skills', 'herdr', 'SKILL.md')).exists()) throw new Error('cloud install wrote the Herdr skill');
if (!(await Bun.file(join(home, '.claude', 'skills', 'repo-harness-cloud-bridge', 'SKILL.md')).exists())) {
  throw new Error('cloud install did not install repo-harness-cloud-bridge');
}
if (await Bun.file(join(home, '.codex', 'skills', 'repo-harness-cloud-bridge', 'SKILL.md')).exists()) {
  throw new Error('cloud install wrote repo-harness-cloud-bridge into codex skills');
}
const { checks } = await Bun.file(join(tmp, 'cloud-doctor.json')).json();
const { realpathSync } = await import('node:fs');
const expectedPi = realpathSync(join(tmp, 'cloud-pi-bin', 'pi'));
const piPath = checks.find(row => row.id === 'pi-path');
const piVersion = checks.find(row => row.id === 'pi-cli-version');
console.log(`[tarball-smoke] cloud Pi: ${piPath?.detail} (${piVersion?.detail})`);
if (piPath?.status !== 'ok' || piPath.detail !== expectedPi || piVersion?.status !== 'ok') {
  throw new Error(`cloud doctor must probe the supported Pi host at ${expectedPi}`);
}
const profile = checks.find(row => row.id === 'install-profile');
if (profile?.status !== 'ok' || !profile.remote_only?.includes('board dispatch') || !profile.remote_only?.includes('seats')) {
  throw new Error(`cloud doctor install-profile: ${JSON.stringify(profile)}`);
}
const cloudBridgeRow = checks.find(row => row.id === 'skill-projection')?.skills
  ?.find(row => row.host === 'claude' && row.name === 'repo-harness-cloud-bridge');
if (cloudBridgeRow?.ok !== true) {
  throw new Error(`cloud doctor skill-projection missing ok repo-harness-cloud-bridge: ${JSON.stringify(cloudBridgeRow)}`);
}
const failed = checks.filter(row => row.status === 'fail');
if (failed.length) throw new Error(`cloud doctor failed checks: ${failed.map(row => `${row.id}: ${row.detail}`).join('; ')}`);
const dispatch = await Bun.file(join(tmp, 'cloud-dispatch.err')).text();
if (dispatchStatus !== '1' || !dispatch.includes('remote_only: rh board dispatch')) throw new Error(`cloud board dispatch did not fail closed (${dispatchStatus}): ${dispatch}`);
// The cloud profile installs no host hook adapters (#4072), so a clean HOME gets no Claude settings file.
if (await Bun.file(join(home, '.claude', 'settings.json')).exists()) throw new Error('cloud install wrote ~/.claude/settings.json');
JS_EOF
    echo '[tarball-smoke] OK: cloud profile install, doctor, remote-only refusal and no hook settings.'
  )
fi

if [[ "$(bun -p 'process.platform')" != win32 ]]; then
  (
    export HOME="$SMOKE_HOME/antigravity" BUN_INSTALL="$TMP_DIR/antigravity-bun" TMPDIR="$TMP_DIR/antigravity-tmp"
    export PATH="$APP_DIR/node_modules/.bin:$PATH"
    mkdir -p "$HOME" "$TMPDIR" "$BUN_INSTALL/install/global/node_modules"
    # The global hook command must resolve the bundle from the same installed tarball.
    ln -s "$INSTALLED_ROOT" "$BUN_INSTALL/install/global/node_modules/$PACKAGE_NAME"
    cd "$TARGET_REPO"
    printf 'FAKE=antigravity-smoke\n' >.env
    "$CLI" install --target antigravity --report-language en --no-external-skills
    bun - "$INSTALLED_ROOT" "$HOME" "$TARGET_REPO" <<'JS_EOF'
import { join } from 'node:path';

const [, , installedRoot, home, repo] = process.argv;
const { HOOK_EVENT_TELEMETRY_PATH } = await import(`${installedRoot}/src/cli/hook/event-telemetry.ts`);
const { readSegmentedLog } = await import(`${installedRoot}/src/effects/segmented-log.ts`);
const config = join(home, '.gemini', 'config');
const hooks = (await Bun.file(join(config, 'hooks.json')).json())['repo-harness'];
const conversationId = 'tarball-smoke-antigravity';
function invoke(event, handler, extra = {}) {
  const result = Bun.spawnSync(['/bin/sh', '-c', handler.command], {
    cwd: config,
    stdin: Buffer.from(JSON.stringify({ hookEventName: event, cwd: repo, conversationId, ...extra })),
  });
  if (result.exitCode !== 0 || result.stderr.length) {
    throw new Error(`Antigravity ${event} failed (${result.exitCode}): ${result.stderr.toString()}`);
  }
  return result.stdout.length ? JSON.parse(result.stdout.toString()) : null;
}

const bash = hooks.PreToolUse.find(group => group.matcher === 'run_command').hooks[0];
const edit = hooks.PreToolUse.find(group => group.matcher.split('|').includes('write_file')).hooks[0];
invoke('SessionStart', hooks.SessionStart[0]);
for (const [handler, toolCall, decision] of [
  [bash, { name: 'run_command', args: { CommandLine: 'cat .env' } }, 'deny'],
  // The hook only judges the target path. It never opens or edits this file.
  [edit, { name: 'write_file', args: { Path: '/etc/hosts' } }, 'deny'],
]) {
  if (invoke('PreToolUse', handler, { toolCall })?.decision !== decision) {
    throw new Error(`Expected Antigravity ${toolCall.name} to return ${decision}`);
  }
}
invoke('PreInvocation', hooks.PreInvocation[0], { invocationNum: 0 });
const events = [...readSegmentedLog(join(repo, HOOK_EVENT_TELEMETRY_PATH), repo) ?? []].map(line => JSON.parse(line));
for (const [event, route] of [['SessionStart', 'default'], ['UserPromptSubmit', 'inbox']]) {
  if (!events.some(row => row.host === 'antigravity' && row.session_id === conversationId && row.event === event && row.route_id === route && row.exit_code === 0)) {
    throw new Error(`Missing successful Antigravity hook event ${event}.${route}`);
  }
}
JS_EOF
    # Other installed hosts and repo checks can set doctor's exit status to 1.
    doctor_status=0
    "$CLI" doctor --json >"$TMP_DIR/antigravity-doctor.json" || doctor_status=$?
    if [[ "$doctor_status" -gt 1 ]]; then exit "$doctor_status"; fi
    setup_status=0
    "$CLI" setup check --json >"$TMP_DIR/antigravity-setup.json" || setup_status=$?
    if [[ "$setup_status" -gt 1 ]]; then exit "$setup_status"; fi
    bun - "$TMP_DIR/antigravity-doctor.json" "$TMP_DIR/antigravity-setup.json" <<'JS_EOF'
const { checks } = await Bun.file(process.argv[2]).json();
const { checks: setup } = await Bun.file(process.argv[3]).json();
for (const id of ['antigravity-native-activation', 'antigravity-direct-command', 'antigravity-global-rules', 'antigravity-skills']) {
  const check = checks.find(row => row.id === id);
  if (check?.status !== 'ok') throw new Error(`Antigravity doctor ${id}: ${check?.detail ?? 'missing check'}`);
  if (setup.find(row => row.id === `doctor.${id}`)?.status !== 'ok') throw new Error(`Antigravity setup check did not report ${id} as ready`);
}
for (const id of ['agy-path', 'agy-cli-version']) {
  const check = checks.find(row => row.id === id);
  if (!check || !setup.some(row => row.id === `doctor.${id}` && row.status === check.status)) {
    throw new Error(`Antigravity doctor and setup check did not report the same ${id} status`);
  }
}
if (setup.find(row => row.id === 'status.adapter.antigravity')?.status !== 'ok') {
  throw new Error('Antigravity setup check did not report a configured adapter');
}
JS_EOF
    "$CLI" uninstall --target antigravity
    bun - "$HOME/.gemini/config" <<'JS_EOF'
const config = process.argv[2];
const hooks = Bun.file(`${config}/hooks.json`);
if ((await hooks.exists() && 'repo-harness' in await hooks.json())
  || await Bun.file(`${config}/AGENTS.md`).exists()
  || await Bun.file(`${config}/skills/repo-harness/SKILL.md`).exists()) {
  throw new Error('Antigravity uninstall kept a managed hook, rules file, or router skill');
}
JS_EOF
    echo '[tarball-smoke] OK: Antigravity install, hooks, doctor, and uninstall.'
  )
fi

echo "[tarball-smoke] OK: ${PACKAGE_NAME}-${PACKAGE_VERSION}.tgz installs, serves the packaged Operator, and packaged CLI bins start."
