import { describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { existsSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { capProcessOutput, runProcess } from "../src/effects/process-runner";
import { createAsyncSemaphore } from "../src/effects/process-budget";
import {
  processGroupExists,
  taskkillAttemptSucceeded,
  terminateProcessGroup,
  terminateProcessGroupSync,
} from "../src/effects/process-group-termination";

describe("process runner", () => {
  test("captures status and redacts common secrets from output and command args", () => {
    const result = runProcess(
      process.execPath,
      ["-e", "console.log('api_key=super-secret'); console.error('Bearer abc123')", "token=hidden"],
      { maxOutputBytes: 1024 },
    );

    expect(result.ok).toBe(true);
    expect(result.stdout).toContain("api_key=[redacted]");
    expect(result.stdout).not.toContain("super-secret");
    expect(result.stderr).toContain("Bearer [redacted]");
    expect(result.stderr).not.toContain("abc123");
    expect(result.command.join(" ")).toContain("token=[redacted]");
    expect(result.command.join(" ")).not.toContain("hidden");
  });

  test("passes input to the command in direct and supervised modes, and gives a supervised command no stdin without it", () => {
    const echo = ["-e", "process.stdout.write(JSON.stringify(require('fs').readFileSync(0, 'utf8')))"];
    const input = `${"路徑/檔案.ts\n".repeat(20_000)}`;
    for (const processGroup of [false, true]) {
      const result = runProcess(process.execPath, echo, { input, processGroup, maxOutputBytes: 1024 * 1024 });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toBe(input);
    }
    expect(JSON.parse(runProcess(process.execPath, echo, { processGroup: true }).stdout)).toBe("");
  });

  test("caps output with an explicit truncation marker", () => {
    expect(capProcessOutput("0123456789", 5)).toBe("01234\n[output truncated after 5 bytes]");
  });

  test("can execute with an exact environment instead of inheriting the caller", () => {
    const inheritedKey = "REPO_HARNESS_PROCESS_RUNNER_INHERITED";
    const previous = process.env[inheritedKey];
    process.env[inheritedKey] = "caller-value";
    try {
      const result = runProcess(
        process.execPath,
        ["-e", `console.log(process.env.${inheritedKey} ?? "missing")`],
        { env: { PATH: process.env.PATH }, inheritEnv: false },
      );

      expect(result.ok).toBe(true);
      expect(result.stdout.trim()).toBe("missing");
    } finally {
      if (previous === undefined) delete process.env[inheritedKey];
      else process.env[inheritedKey] = previous;
    }
  });

  test("reports timed out processes without throwing", () => {
    const result = runProcess(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { timeoutMs: 20 });

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.launchFailed).toBe(false);
    expect(result.error).toContain("process timed out after 20ms");
    expect(result.stderr).toContain("process timed out after 20ms");
  });

  test("distinguishes confirmed pre-launch spawn failures from started exits in direct and supervised modes", () => {
    const root = mkdtempSync(join(tmpdir(), "process-runner-launch-failed-"));
    try {
      const missing = join(root, "does-not-exist");
      const nonExec = join(root, "not-executable");
      writeFileSync(nonExec, "#!/bin/sh\necho nope\n");
      chmodSync(nonExec, 0o644);
      for (const processGroup of [false, true]) {
        const missingResult = runProcess(missing, ["--version"], { processGroup });
        expect(missingResult.ok).toBe(false);
        expect(missingResult.timedOut).toBe(false);
        expect(missingResult.launchFailed).toBe(true);
        expect(missingResult.error).not.toBe("");

        if (process.platform !== "win32") {
          const noExecResult = runProcess(nonExec, [], { processGroup });
          expect(noExecResult.ok).toBe(false);
          expect(noExecResult.timedOut).toBe(false);
          expect(noExecResult.launchFailed).toBe(true);
          const invalidInterpreter = join(root, "invalid-interpreter");
          writeFileSync(invalidInterpreter, `#!${join(root, "missing-interpreter")}\n`);
          chmodSync(invalidInterpreter, 0o755);
          const interpreterResult = runProcess(invalidInterpreter, [], { processGroup });
          expect(interpreterResult.ok).toBe(false);
          expect(interpreterResult.timedOut).toBe(false);
          expect(interpreterResult.launchFailed).toBe(true);
          expect(interpreterResult.error).not.toBe("");
        }
        const nonzeroExit = runProcess(process.execPath, ["-e", "process.exit(127)"], { processGroup });
        expect(nonzeroExit.status).toBe(127);
        expect(nonzeroExit.launchFailed).toBe(false);

        const exitResult = runProcess(process.execPath, ["-e", "process.exit(1)"], { processGroup });
        expect(exitResult.ok).toBe(false);
        expect(exitResult.timedOut).toBe(false);
        expect(exitResult.launchFailed).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("supervised runs include TERM-resistant process cleanup inside an absolute deadline", () => {
    const root = mkdtempSync(join(tmpdir(), "process-runner-deadline-"));
    try {
      const marker = join(root, "started");
      const started = Date.now();
      const result = runProcess(process.execPath, ["-e", `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`], {
        processGroup: true,
        deadlineMs: started + 3_000,
      });

      expect(existsSync(marker)).toBe(true);
      expect(processExists(Number(readFileSync(marker, 'utf8')))).toBe(false);
      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThanOrEqual(3_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an expired deadline refuses to start the supervised command", () => {
    const root = mkdtempSync(join(tmpdir(), "process-runner-expired-"));
    try {
      const marker = join(root, "started");
      const result = runProcess(process.execPath, ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "yes")`], {
        processGroup: true,
        deadlineMs: Date.now() - 1,
      });

      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an expired unsupervised deadline refuses execution before executable lookup", () => {
    const root = mkdtempSync(join(tmpdir(), "process-runner-expired-unsupervised-"));
    try {
      const result = runProcess(join(root, "must-not-be-looked-up"), [], {
        deadlineMs: Date.now() - 1,
      });
      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(result.stdout).toBe("");
      expect(result.error).not.toContain("ENOENT");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a supervised deadline stays active after the group leader exits", async () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "process-runner-leader-exit-"));
    try {
      const started = join(root, "started");
      const sentinel = join(root, "descendant-survived");
      // The deadline leaves room for supervisor startup, so the leader really
      // exits first and only the TERM-ignoring descendant holds the group.
      const result = runProcess("bash", ["-c", `touch "${started}"; (trap '' TERM; sleep 3; touch "${sentinel}") & exit 0`], {
        processGroup: true,
        deadlineMs: Date.now() + 1_500,
      });

      expect(existsSync(started)).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(true);
      await Bun.sleep(3_000);
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("rejects a relative timeout combined with an absolute deadline", () => {
    expect(() => runProcess(process.execPath, ["-e", ""], { timeoutMs: 100, deadlineMs: Date.now() + 100 }))
      .toThrow("timeoutMs or deadlineMs, not both");
  });

  test("treats only a zero taskkill exit status as confirmed termination", () => {
    expect(taskkillAttemptSucceeded({ status: 0 })).toBe(true);
    expect(taskkillAttemptSucceeded({ status: 1 })).toBe(false);
    expect(taskkillAttemptSucceeded({ status: null })).toBe(false);
    expect(() => taskkillAttemptSucceeded({ status: null, error: new Error("spawn failed") })).toThrow("spawn failed");
  });
});

// The leader exits on SIGTERM; its background grandchild ignores SIGTERM and
// keeps the group alive. The launcher exits after readiness, so the group is
// orphaned and reaped by init, as an abandoned supervised group is.
const TERM_RESISTANT_GRANDCHILD = `trap 'exit 0' TERM; (trap '' TERM; exec sh -c 'echo "$PPID $$"; while :; do sleep 0.05; done') & wait`;
const TERM_HONORING_GROUP = `echo "$$ $$"; while :; do sleep 0.05; done`;

async function startOrphanedGroup(script: string): Promise<{ readonly pgid: number; readonly member: number }> {
  const launcher = spawn(process.execPath, ["-e", [
    "const { spawn } = require('child_process');",
    `const group = spawn('bash', ['-c', ${JSON.stringify(script)}], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });`,
    "group.stdout.once('data', (line) => { process.stdout.write(String(line)); process.exit(0); });",
  ].join("\n")], { stdio: ["ignore", "pipe", "inherit"] });
  const ready = await new Promise<string>((resolve, reject) => {
    let buffered = "";
    launcher.stdout!.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      if (buffered.includes("\n")) resolve(buffered.trim());
    });
    launcher.once("error", reject);
    launcher.once("close", () => reject(new Error(`launcher closed before readiness: ${buffered}`)));
  });
  const [pgid, member] = ready.split(" ").map(Number);
  return { pgid: pgid!, member: member! };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pgid: number): void {
  try { process.kill(-pgid, "SIGKILL"); } catch { /* already gone */ }
}

const drivers = [
  ["terminateProcessGroup", (pgid: number, graceMs: number) => terminateProcessGroup(pgid, graceMs)],
  ["terminateProcessGroupSync", async (pgid: number, graceMs: number) => terminateProcessGroupSync(pgid, graceMs)],
] as const;

describe.skipIf(process.platform === "win32")("process group termination", () => {
  for (const [name, terminate] of drivers) {
    test(`${name} kills a TERM-resistant grandchild after its leader exits on SIGTERM`, async () => {
      const { pgid, member: grandchild } = await startOrphanedGroup(TERM_RESISTANT_GRANDCHILD);
      try {
        expect(processExists(grandchild)).toBe(true);

        const termination = await terminate(pgid, 200);

        expect(termination).toEqual({ confirmed: true, forced: true });
        expect(processGroupExists(pgid)).toBe(false);
        expect(processExists(pgid)).toBe(false);
        expect(processExists(grandchild)).toBe(false);
      } finally {
        killGroup(pgid);
      }
    }, 20_000);
  }

  test("ends the grace period when the whole group exits on SIGTERM", async () => {
    const { pgid } = await startOrphanedGroup(TERM_HONORING_GROUP);
    try {
      const started = Date.now();

      const termination = await terminateProcessGroup(pgid, 10_000);

      expect(termination).toEqual({ confirmed: true, forced: false });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(processGroupExists(pgid)).toBe(false);
    } finally {
      killGroup(pgid);
    }
  }, 20_000);

  test("a throwing beforeForce hook stops the escalation", async () => {
    const { pgid, member: grandchild } = await startOrphanedGroup(TERM_RESISTANT_GRANDCHILD);
    try {
      await expect(terminateProcessGroup(pgid, 100, {
        beforeForce: () => { throw new Error("identity lost"); },
      })).rejects.toThrow("identity lost");
      expect(processExists(grandchild)).toBe(true);
    } finally {
      killGroup(pgid);
    }
  }, 20_000);

  test("does not send SIGKILL when the group exits during the beforeForce hook", async () => {
    const { pgid } = await startOrphanedGroup(TERM_RESISTANT_GRANDCHILD);
    try {
      const termination = await terminateProcessGroup(pgid, 100, {
        // A blocking identity check can outlast the group; it exits here before the hook returns.
        beforeForce: () => {
          process.kill(-pgid, "SIGKILL");
          const deadline = Date.now() + 5_000;
          while (processGroupExists(pgid) && Date.now() < deadline) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          }
        },
      });

      expect(termination).toEqual({ confirmed: true, forced: false });
    } finally {
      killGroup(pgid);
    }
  }, 20_000);

  test("does not signal a group that already exited", async () => {
    const child = spawn("true", [], { detached: true, stdio: "ignore" });
    await new Promise((resolve) => child.once("exit", resolve));

    expect(await terminateProcessGroup(child.pid!, 10_000)).toEqual({ confirmed: true, forced: false });
  });

  test("createAsyncSemaphore bounds concurrency and cancels queued waiters on abort without leaking slots", async () => {
    const sem = createAsyncSemaphore(1);
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const first = sem.run(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      active--;
      return "first";
    });
    const controller = new AbortController();
    const aborted = sem.run(async () => "never", controller.signal);
    const third = sem.run(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      active--;
      return "third";
    });
    controller.abort();
    await expect(aborted).rejects.toThrow("subprocess wait aborted");
    releaseFirst();
    expect(await Promise.all([first, third])).toEqual(["first", "third"]);
    expect(maxActive).toBe(1);
  });
});
