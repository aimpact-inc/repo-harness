import type { ConversationMessageV1, ConversationThreadV1, OperatorConversationV1 } from "@rh/core/operator/conversation";

const REPOSITORY_ID = "repo_0123456789abcdef";

// A flat 32 x 32 speech bubble: an inert PNG with IHDR, IDAT and IEND only.
const ICON_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAWklEQVR42mOQ1nX4P5CYAUT8/fBkQPCoA0YdMOoAvA54UaJDVTy0HUBuEA8fB4ymgSGRCIe3A0bTwMh0AD7H0L06poXlZDlgwBoktLB8tEk26oBRB6A4YCAxAPleBYihda2SAAAAAElFTkSuQmCC";

const say = (id: string, role: "user" | "assistant", text: string): ConversationMessageV1 => ({
  id,
  role,
  parts: [{ kind: "text", text, truncated: false }],
});

/** Claude: the task tools record no plan that crosses, so `plan` is null. */
const ORCHESTRATOR: ConversationThreadV1 = {
  thread_id: `thread_${"0".repeat(32)}`,
  binding: `binding_${"0".repeat(64)}`,
  issue: null,
  host: "claude",
  availability: { state: "available", source: "log" },
  messages: [
    {
      id: "m42",
      role: "user",
      parts: [
        { kind: "text", text: "会话页的入口请用这个图标，窄窗口也要看得清楚。", truncated: false },
        { kind: "image", media_type: "image/png", data: ICON_PNG },
      ],
    },
    {
      id: "m43",
      role: "assistant",
      parts: [
        { kind: "thinking", status: "recorded" },
        { kind: "text", text: "收到。我把页面、数据和检查拆成三个任务，图标随页面任务一起做。", truncated: false },
        { kind: "tool_call", name: "TaskCreate", summary: "plan" },
        { kind: "tool_call", name: "Bash", summary: "run" },
      ],
    },
    say("m47", "user", "先保证切换仓库时不会看到上一个仓库的消息。"),
    {
      id: "m48",
      role: "assistant",
      parts: [
        {
          kind: "text",
          text: "这一条已经写进 #812 的验收条件：\n\n- 切换仓库后立即清空旧消息\n- 晚到的响应直接丢弃\n- 草稿保留，发送前提示会话已更换",
          truncated: false,
        },
        { kind: "tool_call", name: "SendMessage", summary: "message" },
      ],
    },
    {
      id: "m53",
      role: "assistant",
      parts: [
        { kind: "tool_call", name: "Read", summary: "read" },
        {
          kind: "text",
          text: "#812 的补丁已完成，#813 正在核对窄窗口布局，#814 的终端还在跑检查。#815 的会话尚未绑定，暂时看不到消息。",
          truncated: false,
        },
      ],
    },
  ],
  omitted_messages: 18,
  source_truncated: false,
  activity: [
    { message_id: "m43", tool: "TaskCreate", summary: "plan", file: null },
    { message_id: "m43", tool: "Bash", summary: "run", file: null },
    { message_id: "m48", tool: "SendMessage", summary: "message", file: null },
    { message_id: "m53", tool: "Read", summary: "read", file: null },
  ],
  plan: null,
};

const CODEX_WORKER: ConversationThreadV1 = {
  thread_id: `thread_${"1".repeat(32)}`,
  binding: `binding_${"1".repeat(64)}`,
  issue: 812,
  host: "codex",
  availability: { state: "available", source: "log" },
  messages: [
    say("m3", "user", "修复切换仓库后仍显示旧消息的问题，并补一个用例。"),
    {
      id: "m5",
      role: "assistant",
      parts: [
        { kind: "thinking", status: "recorded" },
        { kind: "tool_call", name: "update_plan", summary: "plan" },
        { kind: "tool_call", name: "exec_command", summary: "run" },
      ],
    },
    {
      id: "m9",
      role: "assistant",
      parts: [
        { kind: "text", text: "旧响应晚于切换到达时会覆盖新页面。现在先比较仓库，再接受响应。", truncated: false },
        {
          kind: "code_change",
          tool: "apply_patch",
          file: "message-list.ts",
          diff: [
            "@@ export function accept(page, reply) {",
            "-  return reply;",
            "+  // 晚到的响应属于上一个仓库",
            "+  if (reply.repository !== page.repository) return page;",
            "+  return { ...page, messages: reply.messages };",
            " }",
          ].join("\n"),
          additions: 3,
          deletions: 1,
          truncated: false,
        },
      ],
    },
    {
      id: "m14",
      role: "assistant",
      parts: [
        { kind: "tool_call", name: "exec_command", summary: "run" },
        { kind: "text", text: "新用例通过，正在跑受影响的其余用例。", truncated: false },
      ],
    },
  ],
  omitted_messages: 0,
  source_truncated: false,
  activity: [
    { message_id: "m5", tool: "update_plan", summary: "plan", file: null },
    { message_id: "m5", tool: "exec_command", summary: "run", file: null },
    { message_id: "m9", tool: "apply_patch", summary: "edit", file: "message-list.ts" },
    { message_id: "m14", tool: "exec_command", summary: "run", file: null },
  ],
  plan: {
    message_id: "m5",
    steps: [
      { text: "重现旧消息残留", status: "completed" },
      { text: "丢弃上一个仓库的响应", status: "completed" },
      { text: "运行受影响的用例", status: "in_progress" },
      { text: "整理交接说明", status: "pending" },
    ],
    omitted_steps: 0,
  },
};

const PI_WORKER: ConversationThreadV1 = {
  thread_id: `thread_${"2".repeat(32)}`,
  binding: `binding_${"2".repeat(64)}`,
  issue: 813,
  host: "pi",
  availability: { state: "available", source: "log" },
  messages: [
    say("m1", "user", "核对 920 宽度下的双栏布局。"),
    {
      id: "m4",
      role: "assistant",
      parts: [
        { kind: "tool_call", name: "read", summary: "read" },
        { kind: "image_placeholder", reason: "unsupported" },
        { kind: "text", text: "长标题会把右栏挤窄，改成单行截断后两栏宽度稳定。", truncated: false },
        { kind: "omitted", reason: "sensitive" },
      ],
    },
  ],
  omitted_messages: 0,
  source_truncated: false,
  activity: [{ message_id: "m4", tool: "read", summary: "read", file: null }],
  plan: null,
};

/** The log is unavailable, so the page shows the pane text. */
const AGY_WORKER: ConversationThreadV1 = {
  thread_id: `thread_${"3".repeat(32)}`,
  binding: `binding_${"3".repeat(64)}`,
  issue: 814,
  host: "agy",
  availability: { state: "available", source: "pane" },
  messages: [
    {
      id: "m0",
      role: "terminal",
      parts: [{ kind: "text", text: "正在检查界面文案\n  12 项通过\n   0 项失败\n等待下一条消息", truncated: false }],
    },
  ],
  omitted_messages: 0,
  source_truncated: false,
  activity: [],
  plan: null,
};

const UNBOUND_WORKER: ConversationThreadV1 = {
  thread_id: `thread_${"4".repeat(32)}`,
  binding: `binding_${"4".repeat(64)}`,
  issue: 815,
  host: "claude",
  availability: { state: "unavailable", reason: "session_unbound" },
  messages: [],
  omitted_messages: 0,
  source_truncated: false,
  activity: [],
  plan: null,
};

export const CONVERSATION: OperatorConversationV1 = {
  protocol: 1,
  kind: "operator_conversation",
  repository_id: REPOSITORY_ID,
  orchestrator: ORCHESTRATOR,
  workers: [CODEX_WORKER, PI_WORKER, AGY_WORKER, UNBOUND_WORKER],
};

/** The same mailbox thread after the orchestrator seat took a new session. */
export const REBOUND_CONVERSATION: OperatorConversationV1 = {
  ...CONVERSATION,
  orchestrator: {
    ...ORCHESTRATOR,
    binding: `binding_${"5".repeat(64)}`,
    messages: [say("m0", "assistant", "新会话已接手，正在读取任务进度。")],
    omitted_messages: 0,
    activity: [],
  },
};

export const EMPTY_CONVERSATION: OperatorConversationV1 = { ...CONVERSATION, orchestrator: null, workers: [] };
