import { describe, expect, spyOn, test } from "bun:test";
import { Command, CommanderError } from "commander";
import { buildProgram } from "../../src/cli/index";
import { bbsContext, bbsMatch, createBbsJournal, formatBbsContext, projectBbsTags, type BbsJournalV1 } from "../../src/core/board/bbs";
import { MAX_RECORDS, MAX_SUGGESTIONS, MAX_TAGS } from "../../src/core/board/bbs/contract";
import { tagHashes } from "../../src/core/board/bbs/journal";
import { MAX_TAG_LENGTH } from "../../src/core/board/bbs/tags";
import { SEAT_MAILBOX_KEY_ENV } from "../../src/core/board/seats-dispatch/seat-reset";
import { registerCommandOutput } from "../../src/cli/commands/board/command-output";
import { BOARD_JUDGMENT_OUTPUT, renderBoardJudgment } from "../../src/cli/commands/board/judgment";
import { collectCommandManifest, type ManifestCommand } from "../../src/cli/commands/commands";
import { registerSeatsInputCommand } from "../../src/cli/commands/seats-input";
import * as mailbox from "../../src/effects/board/mailbox-client";
import { takeSeatMailboxKey } from "../../src/effects/seat-mailbox-key";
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
} from "../../src/cli/installer/command-environment";
import { checkBbsCommands, checkBoardJudgmentCommands, checkBoundedCommandOutput, checkCommandEnvironments, checkSpan } from "../../scripts/check-cli-manifest";

type Manifest = {
  kind: string; protocol: number;
  commands: ManifestCommand[];
};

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

type FixtureReply = (request: Readonly<Record<string, unknown>>) => mailbox.MailboxClientResponse;

async function mailboxCli(argv: string[], response: mailbox.MailboxClientResponse | Error | FixtureReply, bound = true) {
  const calls: { key: string; request: Readonly<Record<string, unknown>> }[] = [];
  const reply: typeof mailbox.mailboxClientRequest = (_env, key, request) => {
    calls.push({ key, request });
    if (response instanceof Error) throw response;
    return typeof response === "function" ? response(request) : response;
  };
  const sync = spyOn(mailbox, "mailboxClientRequest").mockImplementation(reply);
  const client = spyOn(mailbox, "mailboxClientRequestAsync").mockImplementation(async (...args) => reply(...args));
  let stdout = "", stderr = "";
  const out = spyOn(process.stdout, "write").mockImplementation(chunk => { stdout += String(chunk); return true; });
  const err = spyOn(process.stderr, "write").mockImplementation(chunk => { stderr += String(chunk); return true; });
  const previous = process.exitCode;
  takeSeatMailboxKey(bound ? { [SEAT_MAILBOX_KEY_ENV]: "fixture-key" } : {});
  process.exitCode = 0;
  try {
    await buildProgram().parseAsync(argv, { from: "user" }).catch(error => {
      if (!(error instanceof CommanderError)) throw error;
      process.exitCode = error.exitCode;
    });
    return { stdout, stderr, code: process.exitCode, calls };
  } finally {
    sync.mockRestore();
    client.mockRestore();
    out.mockRestore();
    err.mockRestore();
    takeSeatMailboxKey({});
    process.exitCode = previous ?? 0;
  }
}

describe("rh mail processed", () => {
  test("registers one local message ID and only the JSON switch", () => {
    const root = buildProgram();
    const entry = collectCommandManifest(root).find(command => command.path.join(" ") === "mail processed");
    expect(entry).toMatchObject({
      environment: "local", passthrough: false, arguments: ["<message-id>"],
      options: [{ flags: "--json", required: false }],
    });
    expect(checkSpan(root, "rh mail processed <message-id> [--json]")).toEqual([]);
  });

  test("ACK sends no processing request until the orchestrator explicitly confirms handling", async () => {
    const message_id = "worker-report";
    const ack = await mailboxCli(["mail", "ack", message_id, "--json"], {
      ok: true, result: { message_id, state: "acknowledged", body: "done" },
    });
    expect(ack.code).toBe(0);
    expect(ack.calls).toEqual([{ key: "fixture-key", request: { op: "acknowledge", message_id } }]);
    const result = { message_id, state: "processed" };
    const processed = await mailboxCli(["mail", "processed", message_id, "--json"], { ok: true, result });
    expect(processed.calls).toEqual([{ key: "fixture-key", request: { op: "process_message", message_id } }]);
    expect(processed).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(processed.stdout)).toEqual({ ok: true, result });
  });

  test("displays only the matching processing receipt in either output mode", async () => {
    const receipt = { message_id: "notice:123", state: "processed" };
    const response = { ok: true, result: { ...receipt, body: "private", session_id: "private" } } as const;
    const argv = ["mail", "processed", receipt.message_id];
    const text = await mailboxCli(argv, response);
    expect(text).toMatchObject({ code: 0, stderr: "", stdout: "notice:123 processed\n" });
    const json = await mailboxCli([...argv, "--json"], response);
    expect(json).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({ ok: true, result: receipt });
  });

  test("rejects missing bindings and caller overrides without sending or echoing them", async () => {
    const refused = { ok: false, error: "unexpected" } as const;
    const argv = ["mail", "processed"];
    expect(await mailboxCli([...argv, "id"], refused, false)).toEqual({
      calls: [], code: 1, stdout: "", stderr: "mail_caller_unbound\n",
    });
    for (const args of [
      [], [""], ["x".repeat(129)], ["/private/path"], ["private body"], ["id", "private"],
      ...["role", "repository-id", "assignment-id", "session-id", "socket", "body", "key", "provider"]
        .map(flag => ["id", `--${flag}=private`]),
    ]) {
      const invalid = await mailboxCli([...argv, ...args], refused);
      expect(invalid).toMatchObject({ calls: [], code: 1, stdout: "" });
      expect(invalid.stderr).not.toBe("");
      expect(invalid.stderr).not.toContain("private");
    }
  });

  test("fails without disclosing service data, retrying or reading on an uncertain outcome", async () => {
    const argv = ["mail", "processed", "report", "--json"];
    for (const error of ["mail_scope_denied", "mail_state_transition_refused", "mailbox_client_timeout", "private fixture-key"]) {
      const response = { ok: false, error, result: { body: "private" } } as const;
      const refused = await mailboxCli(argv, response);
      expect(refused.calls).toEqual([{ key: "fixture-key", request: { op: "process_message", message_id: "report" } }]);
      expect(refused).toMatchObject({ code: 1, stdout: "", stderr: error.includes("private") ? "mailbox_client_failed\n" : error + "\n" });
    }
    for (const response of [
      new Error("private fixture-key"),
      { ok: true, result: { message_id: "private", state: "processed" } },
      { ok: true, result: { message_id: "report", state: "acknowledged" } },
    ] as const) {
      const invalid = await mailboxCli(argv, response);
      expect(invalid).toMatchObject({ code: 1, stdout: "", stderr: "mailbox_client_failed\n" });
      expect(invalid.calls).toHaveLength(1);
    }
  });
});

describe("BBS CLI", () => {
  test("board context returns the pinned page, its continuation and the next delta with one bound read each", async () => {
    const base = Array.from({ length: MAX_RECORDS + 1 }, (_, i) => ({
      kind: "issue" as const, repository_id: "7", parent: 100, issue: i + 1, tag_hashes: null,
    }));
    const journal = { ...createBbsJournal("7", "fixture"), base, floor: base.length };
    const page = bbsContext(journal);
    const cold = await mailboxCli(["board", "context"], { ok: true, result: page });
    expect(cold.calls).toEqual([{ key: "fixture-key", request: { op: "bbs_context" } }]);
    expect(cold.stdout.trimEnd().split("\n")).toHaveLength(MAX_RECORDS + 1);
    expect(cold.stdout).toBe(formatBbsContext(page) + "\n");
    const changed = { ...journal, events: [{ seq: 21, key: "7:100:issue:1", row: null }] };
    let since = page.cursor;
    for (const more of [true, false]) {
      const result = bbsContext(changed, since);
      const next = await mailboxCli(["board", "context", "--since", since, "--json"], { ok: true, result });
      expect(next.calls).toEqual([{ key: "fixture-key", request: { op: "bbs_context", since } }]);
      expect(next.stdout.trimEnd().split("\n")).toHaveLength(1);
      expect(JSON.parse(next.stdout)).toEqual({ ...result, more });
      since = result.cursor;
    }
    const maxCursor = "c".repeat(128);
    const boundary = await mailboxCli(["board", "context", "--since", maxCursor], { ok: false, error: "bbs_cursor_invalid" });
    expect(boundary.calls).toEqual([{ key: "fixture-key", request: { op: "bbs_context", since: maxCursor } }]);
    expect(boundary.stderr).toBe("bbs_cursor_invalid\n");
  });

  test("mail match preserves explicit repeated tags and returns only suggestions for judgment", async () => {
    const journal: BbsJournalV1 = {
      ...createBbsJournal("7", "fixture"), floor: 1,
      parents: [{ parent: 1, freshness: "fresh", observed_at: "2026-12-20T01:00:00.000Z" }],
      base: [{ kind: "issue", repository_id: "7", parent: 1, issue: 2, tag_hashes: tagHashes(projectBbsTags("tags: mail, 報告._+-9")) }],
    };
    const matchRequest: FixtureReply = request => ({ ok: true, result: bbsMatch(journal, request.tags as string[]) });
    const result = { repository_id: "7", freshness: "fresh", judgment_required: true, suggestions: [{ parent: 1, issue: 2, matches: 2 }] };
    const tags = ["Mail", "x".repeat(64), "𐐀".repeat(64), "報告._+-９", ...Array(MAX_TAGS - 4).fill("other")];
    const argv = ["mail", "match", ...tags.flatMap(tag => ["--tag", tag])];
    const match = await mailboxCli([...argv, "--json"], matchRequest);
    expect(match.calls).toEqual([{ key: "fixture-key", request: { op: "bbs_match", tags } }]);
    expect(match).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(match.stdout)).toEqual(result);
    const text = await mailboxCli(argv, matchRequest);
    expect(text.stdout).toContain("judgment_required=true");
    expect(text.stdout).toContain("issue=#2");
    expect(text.stdout).not.toContain("fixture-key");
  });

  test("mail match rejects invalid tags before the RPC without echoing input", async () => {
    for (const tag of [
      "", "private text", " private", "private\t", "reports/cli", ".private",
      "x".repeat(65), "x".repeat(128), "x".repeat(129), "𐐀".repeat(65), "x".repeat(63) + "ﬀ",
    ]) {
      const refused = await mailboxCli(["mail", "match", "--tag", tag], { ok: false, error: "unexpected" });
      expect(refused).toMatchObject({ calls: [], code: 1, stdout: "" });
      expect(refused.stderr).toMatch(/^mail_request_invalid\n/);
      expect(refused.stderr).not.toMatch(/private|fixture-key/);
      if (tag) expect(refused.stderr).not.toContain(tag);
    }
  });

  test("rejects scope overrides, free text and invalid counts before the RPC without echoing input", async () => {
    for (const argv of [
      ["board", "--parent", "private/repo#1", "context"], ["board", "context", "--parent", "1"],
      ["board", "context", "--since", "private", "--since", "other"],
      ["mail", "match", "--tag", "blue", "--repository-id=private"], ["mail", "match", "--tag", "blue", "private"],
      ["mail", "match", "--tag", "blue", "--tag=private/path"],
      ["board", "context", "--since", "x".repeat(129)],
      ["mail", "match"], ["mail", "match", ...Array(MAX_TAGS + 1).fill("--tag=x")],
    ]) {
      const refused = await mailboxCli(argv, { ok: false, error: "unexpected" });
      expect(refused.calls).toEqual([]);
      expect(refused.code).not.toBe(0);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).not.toMatch(/private|fixture-key/);
    }
  });

  test("fails on missing binding, scope or cursor errors without retrying or resetting", async () => {
    const argv = ["board", "--json", "context", "--since", "private"];
    const unbound = await mailboxCli(argv, { ok: false, error: "unexpected" }, false);
    expect(unbound).toEqual({ calls: [], code: 1, stdout: "", stderr: "mail_caller_unbound\n" });
    for (const error of ["mail_scope_denied", "bbs_not_ready", "bbs_cursor_expired", "bbs_cursor_invalid", "bbs_invalid", "bbs_limit", "private fixture-key"]) {
      const refused = await mailboxCli(argv, { ok: false, error });
      expect(refused.calls).toEqual([{ key: "fixture-key", request: { op: "bbs_context", since: "private" } }]);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr.trim()).toBe(error.includes("private") ? "mailbox_client_failed" : error);
    }
    const invented = await mailboxCli(argv, { ok: false, error: "bbs_scope_missing" });
    expect(invented.calls).toEqual([{ key: "fixture-key", request: { op: "bbs_context", since: "private" } }]);
    expect(invented).toMatchObject({ code: 1, stdout: "", stderr: "mailbox_client_failed\n" });
    const thrown = await mailboxCli(argv, new Error("private fixture-key"));
    expect(thrown.calls).toEqual([{ key: "fixture-key", request: { op: "bbs_context", since: "private" } }]);
    expect(thrown).toMatchObject({ code: 1, stdout: "", stderr: "mailbox_client_failed\n" });
  });

  test("refuses extra service fields before either output mode and verifies the live manifest", async () => {
    for (const [args, page] of [
      [["board", "context"], bbsContext(createBbsJournal("7", "fixture"))],
      [["mail", "match", "--tag", "blue", "--json"], { repository_id: "7", freshness: "fresh", judgment_required: true, suggestions: [] }],
    ] as const) {
      const refused = await mailboxCli([...args], { ok: true, result: { ...page, body: "private" } });
      expect(refused).toMatchObject({ code: 1, stdout: "", stderr: "bbs_invalid\n" });
    }
    const root = buildProgram();
    expect(checkBbsCommands(root)).toEqual([]);
    expect(checkSpan(root, "rh board context --parent 1")).toContain('unknown option "--parent" for "rh board context"');
    expect(checkSpan(root, "rh board context --since opaque --json")).toEqual([]);
    expect(checkSpan(root, "rh mail match --tag blue --tag mail --json")).toEqual([]);
  });
});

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
  });

  test("BBS read-only commands register their environment, options and core output limits", async () => {
    const { commands } = await manifest();
    expect(commands.find(entry => entry.path.join(" ") === "board context")).toMatchObject({
      environment: "local", passthrough: false, arguments: [],
      options: [
        { flags: "--since <opaque-cursor>", required: false },
        { flags: "--json", required: false },
      ],
      output: { fields: ["repository_id", "freshness", "cursor", "more", "records"], max_text_lines: MAX_RECORDS + 1,
        items: { field: "records", max_count: MAX_RECORDS } },
    });
    const match = commands.find(entry => entry.path.join(" ") === "mail match");
    expect(match).toMatchObject({
      environment: "local", passthrough: false, arguments: [],
      options: [
        { flags: "--tag <slug>", required: true },
        { flags: "--json", required: false },
      ],
      output: { fields: ["repository_id", "freshness", "judgment_required", "suggestions"], max_text_lines: MAX_SUGGESTIONS + 1,
        items: { field: "suggestions", max_count: MAX_SUGGESTIONS, fields: ["parent", "issue", "matches"] } },
    });
    expect(match?.options[0]?.description).toContain(`${MAX_TAGS} tags`);
    expect(match?.options[0]?.description).toContain(`1–${MAX_TAG_LENGTH} Unicode code points`);
  });

  test("board judgment leaves publish all answer fields and inherit board options only", async () => {
    const root = buildProgram();
    expect(checkBoardJudgmentCommands(root)).toEqual([]);
    const { commands } = await manifest();
    for (const [path, output] of Object.entries(BOARD_JUDGMENT_OUTPUT)) {
      expect(commands.find(entry => entry.path.join(" ") === path)?.output).toEqual(output);
    }
    expect(checkSpan(root, "rh board can-merge --parent 40 --pr 42 --json")).toEqual([]);
    expect(checkSpan(root, "rh board next --parent 40 --json")).toEqual([]);
    expect(checkSpan(root, "rh board can-merge --all")).toHaveLength(1);
    expect(checkSpan(root, "rh board next --issues 41")).toHaveLength(1);
  });

  test("board judgment counts the final LF and shortens only refusal detail", () => {
    const refused = { pr: 42, eligible: false, reason: "held", detail: "" } as const;
    const room = 2048 - Buffer.byteLength(JSON.stringify(refused) + "\n");
    const exact = { ...refused, detail: "x".repeat(room) };
    expect(renderBoardJudgment(exact, true)).toBe(JSON.stringify(exact) + "\n");
    const over = renderBoardJudgment({ ...exact, detail: exact.detail + "x" }, true)!;
    expect(Buffer.byteLength(over)).toBe(2048);
    expect(JSON.parse(over)).toMatchObject({ pr: 42, eligible: false, reason: "held", detail_truncated: true });
    const unit = Array.from({ length: 600 }, (_, i) => i + 1);
    for (const json of [true, false]) expect(renderBoardJudgment({ parent: 40, unit }, json)).toBeNull();
  });

  test("bounded output checks use the registered leaf, inherited options and rendered UTF-8 bytes", () => {
    const root = buildProgram();
    const board = root.commands.find(command => command.name() === "board")!;
    const read = board.commands.find(command => command.name() === "read")!;
    const answer = { json: '{"parent":1234}\n', text: "界界界界\n12\n" };
    const sample = {
      path: "board read", environment: "both", arguments: [],
      options: [["--parent <number>", false], ["--json", false]],
      answers: [answer], max_text_lines: 2, max_bytes: 16,
    } as const;
    expect(checkBoundedCommandOutput(root, sample)).toHaveLength(1);
    const declaration = { fields: ["parent"], max_text_lines: 2, max_bytes: 16 };
    registerCommandOutput(read, declaration);
    expect(() => registerCommandOutput(read, declaration)).toThrow();
    expect(checkBoundedCommandOutput(root, sample)).toEqual([]);
    for (const drift of [
      { options: [["--json", false]] },
      { max_bytes: 17 },
      { max_text_lines: 3 },
    ] as const) {
      expect(checkBoundedCommandOutput(root, { ...sample, ...drift }), JSON.stringify(drift)).toHaveLength(1);
    }
    for (const drift of [
      { json: "{\n" },
      { json: '{"other":1}\n' },
      { json: '{"parent":"界"}\n' },
      { json: '{"parent":1}' },
      { json: '{\n"parent":1\n}\n' },
      { text: "界界界界界\n1\n" },
      { text: "1\n2\n3\n" },
      { text: null },
    ] as const) {
      expect(checkBoundedCommandOutput(root, { ...sample, answers: [answer, { ...answer, ...drift }] }), JSON.stringify(drift)).toHaveLength(1);
    }
  });

  test("seats input-checked is a declared local command with its documented options", () => {
    const root = buildProgram();
    const seats = root.commands.find(command => command.name() === "seats")!;
    if (!seats.commands.some(command => command.name() === "input-checked")) registerSeatsInputCommand(seats);
    const entry = collectCommandManifest(root).find(command => command.path.join(" ") === "seats input-checked");
    expect(entry).toMatchObject({
      environment: "local",
      arguments: ["<sequence>"],
      options: [
        { flags: "--pending-input <state>", required: false },
        { flags: "--open-interaction <state>", required: false },
        { flags: "--json", required: false },
      ],
    });
    for (const span of [
      "rh seats input-checked 3",
      "rh seats input-checked 3 --pending-input none --open-interaction present --json",
    ]) expect(checkSpan(root, span)).toEqual([]);
  });

  test("a leaf lists the options of its ancestors", async () => {
    const { commands } = await manifest();
    const flags = commands.find(entry => entry.path.join(" ") === "board parents")?.options.map(option => option.flags) ?? [];
    expect(flags).toContain("--json");
    expect(flags.some(flag => flag.startsWith("--parent"))).toBe(true);
    const supervisor = commands.find(entry => entry.path.join(" ") === "board supervisor")!;
    expect(supervisor.environment).toBe("local");
    expect(supervisor.options.map(option => option.flags)).toContain("--parent <number>");
    expect(supervisor.options.map(option => option.flags)).not.toContain("--deliver");
    expect(supervisor.options.map(option => option.flags)).not.toContain("--review");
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
    expect(checkSpan(root, "rh arch projection run --request-json x")).toEqual(['arch_command_unknown: projection run in "rh arch projection run"']);
    expect(checkSpan(root, "rh arch validate --format json")).toEqual([]);
    expect(checkSpan(root, "rh arch sync --check --json")).toEqual([]);
    expect(checkSpan(root, "rh arch sync")).toEqual([]);
    expect(checkSpan(root, "rh arch projection verify-pr --base origin/main --json")).toEqual([]);
    // A registered subcommand under the pass-through keeps its option check.
    expect(checkSpan(root, "rh arch projection status --bogus")).toEqual(['unknown option "--bogus" for "rh arch projection status"']);
  });

  test("commands --json exposes a non-null declared environment on every command", async () => {
    const entries = (await manifest()).commands;
    expect(entries.every(entry => entry.environment === "local" || entry.environment === "cloud" || entry.environment === "both")).toBe(true);
    const environments = new Map(entries.map(entry => [entry.path.join(" "), entry.environment]));
    expect(environments.has("seats council")).toBe(false);
    expect(environments.get("board dispatch")).toBe("local");
    // No command starts, addresses or waits for an advisor seat.
    expect([...environments.keys()].filter(path => path.includes("advisor"))).toEqual([]);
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
    const program = buildProgram();
    const names = program.commands.map(command => command.name());
    expect(names).not.toContain("capacity");
    expect(names).toContain("quota");
    expect(names).toContain("herdr");
    const localOnly = localOnlyCommandPaths(program);
    expect(localOnly).toEqual([
      "ask",
      "board closeout",
      "board context",
      "board dispatch",
      "board next",
      "board review",
      "board seats",
      "board supervisor",
      "events",
      "herdr",
    "mail",
      "operator audit-activate",
      "operator pm",
      "operator serve",
      "page",
      "quota",
      "review collect",
      "seats",
      "security review",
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
