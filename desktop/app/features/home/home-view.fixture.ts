import type { HomeView } from "./home-view";

// Sample data from the V3 design canvas (Home board). Static UI only; the live view maps the BBS into HomeView.
export const HOME_VIEW_SAMPLE: HomeView = {
  updated: "14:36",
  gap: null,
  reading: false,
  waiting: 3,
  running: 4,
  stats: [
    { id: "waits", value: 3, detail: "最早一件 1 小时前" },
    { id: "busy", value: 4, detail: "3 个仓库" },
    { id: "merged", value: 5, detail: "3 个仓库" },
    { id: "stuck", value: 1, detail: "byok-sdk #188 · 32 分钟没进展" },
  ],
  // Oldest first. The live BBS has no wait ages yet, so only this sample can be ordered by age.
  waits: [
    {
      id: "plan-r3", repository: "aiphabee", kind: "review", freshness: "fresh",
      title: "aiphabee 首页改版计划 r3",
      context: "aiphabee · 守门人已签 · 比 r2 多 2 个 issue · 1 小时前",
    },
    {
      id: "pr-4349", repository: "repo-harness", kind: "authorization", freshness: "fresh",
      title: "合并 PR #4349 · 席位信箱 PRD",
      context: "repo-harness · CI 通过 · 40 分钟前",
      words: "在总控窗口里说「合并 #4349」",
    },
    {
      id: "q-21", repository: "repo-harness", kind: "question", question_id: "q-21", freshness: "fresh",
      title: "agy 先测共享 server，还是每个席位起私有 server？",
      context: "repo-harness #4350 · 14 分钟前",
      choices: [{ id: "shared", label: "共享 server" }, { id: "private", label: "每席私有 server" }],
      answer: null,
    },
  ],
  nextCheck: { at: "16:00", past: false, cadence: "每小时一次 · 还有 24 分钟", plan: "会派 #4351，收 #4350 的结果" },
  merges: [
    { id: "m-4344", pr: 4344, title: "board：并发上限读 plan", repository: "repo-harness", at: "11:20" },
    { id: "m-4340", pr: 4340, title: "hook：收信 hook 草稿", repository: "repo-harness", at: "10:05" },
    { id: "m-186", pr: 186, title: "Bot 群组只读视图", repository: "byok-sdk", at: "09:42" },
    { id: "m-77", pr: 77, title: "K 线十字光标", repository: "fin-ui", at: "09:10" },
  ],
  repositories: [
    {
      id: "repo-harness", name: "repo-harness", state: "waits", count: 2, doing: "#4350 各家 agent 能力实测",
      workers: [
        { id: "w-4350", family: "codex", label: "Codex · #4350", running: true },
        { id: "w-4352", family: "claude", label: "Claude · #4352", running: true },
        { id: "w-4353", family: "pi", label: "Pi · #4353", running: false },
      ],
      progress: "#4348 · 3/8", observed: null,
    },
    {
      id: "byok-sdk", name: "byok-sdk", state: "stuck", count: 1, doing: "#188 worker 32 分钟没有新消息",
      workers: [
        { id: "w-188", family: "claude", label: "Claude · #188", running: false },
        { id: "w-190", family: "codex", label: "Codex · #190", running: true },
      ],
      progress: "2/6", observed: null,
    },
    {
      id: "fin-ui", name: "fin-ui", state: "running", count: 1, doing: "K 线工作台：成交量副图",
      workers: [{ id: "w-81", family: "claude", label: "Claude · #81", running: true }],
      progress: "1/4", observed: null,
    },
    {
      id: "aiphabee", name: "aiphabee", state: "waits", count: 1, doing: "首页改版计划 r3 等你审阅",
      workers: [{ id: "w-52", family: "agy", label: "agy · #52", running: false }],
      progress: "0/4", observed: null,
    },
    { id: "astrozi", name: "AstroZi", state: "idle", count: null, doing: "上一批 11:02 合并完", workers: [], progress: null, observed: null },
    { id: "archctx", name: "archctx", state: "idle", count: null, doing: "没有进行中的 parent", workers: [], progress: null, observed: null },
  ],
  unreported: [],
};
