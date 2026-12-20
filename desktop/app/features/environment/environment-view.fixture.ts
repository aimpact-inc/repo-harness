import type { EnvironmentView } from "./environment-view";

// Sample data from the V3 design canvas (environment page). Static UI only.
export const ENVIRONMENT_VIEW_SAMPLE: EnvironmentView = {
  checked: "2 分钟前",
  fixes: [
    {
      id: "claude-mcp", title: "Claude 席位还会挂上你机器上的其他 MCP", impact: "只该连 rh 自己的信箱",
      prefill: "Claude 席位只挂 rh 自己的信箱和 Channel MCP。期望：--strict-mcp-config 加 --mcp-config，不挂别的 MCP server。",
      fixed: null, handed: true,
    },
    {
      id: "codex-mcp", title: "Codex 席位继承了约 20 个 MCP server", impact: "暂时改用命令行收信",
      prefill: "Codex 席位改用 rh mail CLI 读信，并列出它继承的 MCP server。期望：读信不走 MCP。",
      fixed: null, handed: false,
    },
    {
      id: "inbox-hook", title: "Claude 和 Pi 没装收信 hook", impact: "有新消息时不会提醒它们",
      prefill: "给 Claude 和 Pi 装上收信 hook。期望：UserPromptSubmit 能看到未读信。",
      fixed: null, handed: false,
    },
    {
      id: "agy-allowlist", title: "agy 命令白名单缺 rh mail、rh ask", impact: "",
      prefill: "", fixed: "2 分钟前改好，复查通过", handed: true,
    },
  ],
  runtimes: [
    { id: "claude", family: "claude", name: "Claude CLI", tone: "ok", state: "正常", login: "已登录", version: null,
      wake: "Channel · 1–2 秒", mail: "MCP", mcp: "多了几个", actions: ["重新登录", "打开配置"] },
    { id: "codex", family: "codex", name: "Codex CLI", tone: "attention", state: "要修", login: "已登录", version: null,
      wake: "codex queue · 约 10 秒", mail: "rh mail CLI", mcp: "20 个，太多", actions: ["重新登录", "打开配置"] },
    { id: "pi", family: "pi", name: "Pi", tone: "ok", state: "正常", login: null, version: "1.9.1",
      wake: "triggerTurn · 约 3 秒", mail: "受管扩展", mcp: "关闭", actions: ["更新", "打开配置"] },
    { id: "agy", family: "agy", name: "Antigravity", tone: "pending", state: "待测", login: null, version: "1.6.1",
      wake: "共享 server · 约 10 秒", mail: "rh mail CLI", mcp: "已关闭", actions: ["登录", "额度"] },
  ],
  seats: [
    { id: "orchestrator", tone: "neutral", label: "总控", value: "Claude · 一直在" },
    { id: "worker", tone: "neutral", label: "worker", value: "Codex、Claude、Pi、agy 按计划派 · 最多 8 个" },
    { id: "gatekeeper", tone: "neutral", label: "守门人", value: "只在签新计划时来，和总控用不同家的模型 · 签完就走" },
  ],
  extras: [
    { id: "skills", tone: "ok", label: "Skills", value: "repo-harness-issue-flow、repo-harness-architecture · 和仓库一致" },
    { id: "hooks", tone: "attention", label: "Hooks", value: "收信 hook 在 Claude 和 Pi 上缺失" },
    { id: "dispatch", tone: "ok", label: "自动派活和信箱", value: "正常" },
    { id: "herdr", tone: "ok", label: "Herdr", value: "正常" },
    { id: "language", tone: "neutral", label: "报告语言", value: "中文" },
  ],
  // A clean needs the selected ids and their digest (`rh worktrees clean --ids … --expected-digest …`), so the page
  // offers the listing command until the model carries a complete selection-bound clean command.
  reclaim: { size: "3.3G", what: "3 个已合并、干净、没在用的 worktree", command: "rh worktrees list" },
  chat: [
    {
      id: "turn-1",
      prompt: "把 rh mail 和 rh ask 加进 agy 席位的命令前缀白名单。期望：agy worker 能直接跑这两个命令。",
      tools: [
        { tool: "setup.check", target: "agy.command_allowlist" },
        { tool: "config.patch", target: "~/.repo-harness/seats/agy.json" },
      ],
      change: ["+ \"rh mail\",", "+ \"rh ask\","],
      reply: "加好了。我重跑了这一项检查，现在通过；只对新开的 agy 席位生效。",
      recheck: "passed",
    },
  ],
};
