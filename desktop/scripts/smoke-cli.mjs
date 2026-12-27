import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { version } from "../../package.json";

export async function smoke(root, scratch) {
  const home = join(scratch, "empty home");
  mkdirSync(home);
  const windows = process.platform === "win32";
  const env = { HOME: home, USERPROFILE: home, PATH: join(root, "bin"), TEMP: home, TMP: home };
  if (windows) Object.assign(env, { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: home, APPDATA: home });
  const cli = [join(root, windows ? "bin/bun.exe" : "bin/bun"), "--no-install", "--no-env-file", `--config=${devNull}`, join(root, "desktop/cli.ts")];
  const full = Bun.spawnSync([cli[0], "--no-install", join(root, "src/cli/index.ts"), "--version"], { env, cwd: home });
  assert.equal(full.exitCode, 0);
  assert.equal(full.stdout.toString().trim(), version);
  const proc = Bun.spawn([...cli, "operator", "serve", "--port", "0", "--exit-on-stdin-close"], {
    env, cwd: home, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const timeout = setTimeout(() => proc.kill(), 30000);
  try {
    let line = "";
    for await (const chunk of proc.stdout) {
      line += new TextDecoder().decode(chunk);
      if (line.includes("\n")) break;
    }
    const { url, protocol } = JSON.parse(line);
    assert.equal(protocol, 4);
    const response = await fetch(new URL("/healthz", url), { signal: AbortSignal.timeout(5000) });
    const health = await response.json();
    assert.equal(health.ok, true);
    assert.equal(health.service, "repo-harness-operator");
    assert.equal(health.protocol, protocol);
    assert.equal(health.version, version);
    const repos = await fetch(new URL("/api/v1/repositories", url), { signal: AbortSignal.timeout(5000) });
    assert.equal(repos.status, 200);
    proc.stdin.end();
    assert.equal(await proc.exited, 0);
  } finally {
    clearTimeout(timeout);
    if (proc.exitCode === null) proc.kill();
  }
  const result = Bun.spawnSync([...cli, "worktrees", "path"], { env, cwd: home });
  assert.equal(JSON.parse(result.stderr.toString()).error.code, "invalid_argument");
  if (!windows) {
    const cwd = join(scratch, "new repository");
    mkdirSync(cwd);
    const isolated = { cwd, env: { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } };
    assert.equal(Bun.spawnSync(["git", "init", "-q"], isolated).exitCode, 0);
    const init = Bun.spawnSync([join(root, "bin/rh"), "init", "--json"], isolated);
    assert.equal(init.exitCode, 0, init.stderr.toString());
    const report = JSON.parse(init.stdout.toString());
    assert.equal(report.steps.find(step => step.step === "verify repo harness")?.status, "ok");
  }
  console.log(`Verified bundled rh ${version} in an empty home`);
}
