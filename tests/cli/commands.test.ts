import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { buildProgram } from "../../src/cli/index";
import {
  assertCommandRunsInEnvironment,
  assertCommandTreeEnvironmentsDeclared,
  CloudOnlyCommandError,
  declareCommandEnvironment,
  hasCommandAction,
  localOnlyCommandPaths,
  RemoteOnlyCommandError,
  undeclaredCommandPaths,
  UndeclaredCommandEnvironmentError,
  type CommandEnvironment,
} from "../../src/cli/installer/command-environment";
import { checkCommandEnvironments, checkSpan } from "../../scripts/check-cli-manifest";

type Manifest = { kind: string; protocol: number; commands: { path: string[]; plugin: string; environment: CommandEnvironment; options: { flags: string }[] }[] };

function executablePaths(command: Command, prefix: string[] = []): string[] {
  return command.commands.flatMap(child => {
    const path = [...prefix, child.name()];
    const entry = child.commands.length === 0 || hasCommandAction(child) ? [path.join(" ")] : [];
    return [...entry, ...executablePaths(child, path)];
  });
}

async function output(argv: string[]): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => void lines.push(line);
  try {
    await buildProgram().parseAsync(["bun", "rh", ...argv]);
  } finally {
    console.log = original;
  }
  return lines;
}

async function manifest(): Promise<Manifest> {
  return JSON.parse((await output(["commands", "--json"])).join("\n")) as Manifest;
}

describe("rh commands", () => {
  test("--json lists every leaf and action-bearing parent, hidden included", async () => {
    const document = await manifest();
    expect(document.kind).toBe("repo-harness.commands");
    expect(document.protocol).toBe(1);
    expect(document.commands.map(entry => entry.path.join(" "))).toEqual(executablePaths(buildProgram()).sort((a, b) => a.localeCompare(b)));
    expect(document.commands.some(entry => entry.path[0] === "__reconcile-installed-runtime")).toBe(true);
  });

  test("plugin is the recorded id, else the nearest ancestor's, else core", async () => {
    const plugins = new Map((await manifest()).commands.map(entry => [entry.path.join(" "), entry.plugin]));
    expect(plugins.get("arch module list")).toBe("architecture");
    expect(plugins.get("herdr notify start")).toBe("peer-runtime");
    expect(plugins.get("review publish")).toBe("core");
    expect(plugins.get("mcp serve")).toBe("mcp");
    expect(plugins.get("mcp access set")).toBe("core");
  });

  test("a leaf lists the options of its ancestors", async () => {
    const { commands } = await manifest();
    const flags = commands.find(entry => entry.path.join(" ") === "board parents")?.options.map(option => option.flags) ?? [];
    expect(flags).toContain("--json");
    expect(flags.some(flag => flag.startsWith("--parent"))).toBe(true);
    const supervisor = commands.find(entry => entry.path.join(" ") === "board supervisor")!;
    expect(supervisor.environment).toBe("local");
    expect(supervisor.options.map(option => option.flags)).toEqual(expect.arrayContaining(["--parent <number>", "--deliver", "--review"]));
  });

  test("every printed path passes the manifest gate", async () => {
    const root = buildProgram();
    const printed = await output(["commands"]);
    expect(printed.length).toBeGreaterThan(0);
    expect(printed.filter(path => checkSpan(root, `rh ${path}`).length > 0)).toEqual([]);
  });

  test("the gate accepts Commander's implicit help command where the CLI prints help", () => {
    const root = buildProgram();
    expect(checkSpan(root, "rh review help")).toEqual([]);
    expect(checkSpan(root, "rh arch module help")).toEqual([]);
    expect(checkSpan(root, "rh arch codegraph")).toContainEqual('arch_command_unknown: codegraph in "rh arch codegraph"');
    expect(checkSpan(root, "rh help")).toEqual([]);
    expect(checkSpan(root, "rh review help publish")).toEqual([]);
    expect(checkSpan(root, "rh help review")).toEqual([]);
    // `rh board` owns an action, so Commander adds no help command there and the CLI rejects the word.
    expect(checkSpan(root, "rh board help")).toContainEqual('unknown command "rh board help"');
  });

  test("the gate reports an implicit help target the CLI cannot resolve", () => {
    const root = buildProgram();
    expect(checkSpan(root, "rh help nosuch")).toContainEqual('unknown command "rh help nosuch"');
    expect(checkSpan(root, "rh review help nosuch")).toContainEqual('unknown command "rh review help nosuch"');
    // `rh arch module` registers no `projection` subcommand, so `help projection` is a target it cannot resolve.
    expect(checkSpan(root, "rh arch module help projection")).toContainEqual('unknown command "rh arch module help projection"');
    // An unknown flag stops the operand list before the target, so the CLI sees no target and exits 0.
    expect(checkSpan(root, "rh review help --json nosuch")).toEqual([]);
  });

  test("an `rh arch` token that no subcommand registers must be a pass entry of the disposition table", () => {
    const root = buildProgram();
    expect(checkSpan(root, "rh arch nosuch")).toEqual(['arch_command_unknown: nosuch in "rh arch nosuch"']);
    expect(checkSpan(root, "rh arch projection run --request-json x")).toEqual(['arch_command_owned: projection run. Use: rh arch projection check|plan|apply in "rh arch projection run"']);
    expect(checkSpan(root, "rh arch validate --format json")).toEqual([]);
    expect(checkSpan(root, "rh arch sync --check --json")).toEqual([]);
    expect(checkSpan(root, "rh arch sync")).toEqual(['arch_command_owned: sync. Use: rh arch projection apply (or rh arch sync --check) in "rh arch sync"']);
    expect(checkSpan(root, "rh arch projection verify-pr --base origin/main --json")).toEqual([]);
    // A registered subcommand under the pass-through keeps its option check.
    expect(checkSpan(root, "rh arch projection status --bogus")).toEqual(['unknown option "--bogus" for "rh arch projection status"']);
  });

  test("commands --json exposes a non-null declared environment on every command", async () => {
    const entries = (await manifest()).commands;
    expect(entries.every(entry => entry.environment === "local" || entry.environment === "cloud" || entry.environment === "both")).toBe(true);
    const environments = new Map(entries.map(entry => [entry.path.join(" "), entry.environment]));
    expect(environments.get("seats council")).toBe("local");
    expect(environments.get("board advisor-timer")).toBe("local");
    expect(environments.get("board dispatch")).toBe("local");
    expect(environments.get("board advisor send")).toBe("local");
    expect(environments.get("board read")).toBe("both");
    expect(environments.get("review collect")).toBe("local");
    expect(environments.get("review publish")).toBe("both");
    expect(environments.get("worktrees runtime")).toBe("local");
    expect(environments.get("worktrees notify-merged")).toBe("local");
    expect(environments.get("worktrees start")).toBe("both");
    expect(environments.get("operator serve")).toBe("local");
    expect(environments.has("operator cleanup-investigation-job")).toBe(false);
    expect(environments.get("operator diagram")).toBe("both");
    expect(environments.get("arch module list")).toBe("both");
    for (const inlinePath of ["__reconcile-installed-runtime", "doctor", "init", "install", "security scan", "status", "uninstall", "update"]) {
      expect(environments.get(inlinePath), inlinePath).toBe("both");
    }

    const root = buildProgram();
    expect(undeclaredCommandPaths(root)).toEqual([]);
    expect(checkCommandEnvironments(root)).toEqual([]);
    expect(() => assertCommandTreeEnvironmentsDeclared(root)).not.toThrow();
  });

  test("localOnlyCommandPaths collapses uniform local subtrees from the live command tree", () => {
    const localOnly = localOnlyCommandPaths(buildProgram());
    expect(localOnly).toEqual([
      "ask",
      "autopilot",
      "board advisor",
      "board advisor-timer",
      "board attention",
      "board closeout",
      "board dispatch",
      "board reap",
      "board review",
      "board seats",
      "board supervisor",
      "capacity publish",
      "events",
      "herdr",
    "mail",
      "operator serve",
      "page",
      "quota",
      "review collect",
      "seats",
      "worktrees notify-merged",
      "worktrees runtime",
    ]);

    // Commander's synthetic `help` command must not block collapsing a group whose visible children are all local.
    const synthetic = new Command("rh");
    const group = synthetic.command("all-local");
    declareCommandEnvironment(group.command("one"), "local").action(() => {});
    declareCommandEnvironment(group.command("two"), "local").action(() => {});
    expect(localOnlyCommandPaths(synthetic)).toEqual(["all-local"]);
  });

  test("environment gate enforces local, cloud, both and fails closed on undeclared commands", () => {
    const root = new Command("rh");
    const localCmd = declareCommandEnvironment(root.command("local-cmd"), "local").action(() => {});
    const cloudCmd = declareCommandEnvironment(root.command("cloud-cmd"), "cloud").action(() => {});
    const bothCmd = declareCommandEnvironment(root.command("both-cmd"), "both").action(() => {});
    const parent = declareCommandEnvironment(root.command("mixed"), "both", { inherit: false }).action(() => {});
    const undeclaredChild = parent.command("forgotten").action(() => {});

    expect(() => assertCommandRunsInEnvironment("cloud", localCmd)).toThrow(RemoteOnlyCommandError);
    expect(() => assertCommandRunsInEnvironment("local", localCmd)).not.toThrow();
    expect(() => assertCommandRunsInEnvironment(null, localCmd)).not.toThrow();

    expect(() => assertCommandRunsInEnvironment("cloud", cloudCmd)).not.toThrow();
    expect(() => assertCommandRunsInEnvironment("local", cloudCmd)).toThrow(CloudOnlyCommandError);
    expect(() => assertCommandRunsInEnvironment(null, cloudCmd)).toThrow(CloudOnlyCommandError);

    for (const profile of ["cloud", "local", null] as const) {
      expect(() => assertCommandRunsInEnvironment(profile, bothCmd)).not.toThrow();
      expect(() => assertCommandRunsInEnvironment(profile, parent)).not.toThrow();
      expect(() => assertCommandRunsInEnvironment(profile, undeclaredChild)).toThrow(UndeclaredCommandEnvironmentError);
    }

    expect(() => assertCommandTreeEnvironmentsDeclared(root)).toThrow(UndeclaredCommandEnvironmentError);
    expect(checkCommandEnvironments(root)).toEqual(['undeclared command environment for "rh mixed forgotten"']);
    expect(() => declareCommandEnvironment(localCmd, "both")).toThrow(/already declares environment/);

    declareCommandEnvironment(undeclaredChild, "local");
    expect(() => assertCommandTreeEnvironmentsDeclared(root)).not.toThrow();
  });
});
