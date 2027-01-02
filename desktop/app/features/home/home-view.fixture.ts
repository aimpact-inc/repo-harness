import type { HomeView } from "./home-view";

// Sample data from the V3 design canvas (Home board). Static UI only; the live view maps the BBS into HomeView.
export const HOME_VIEW_SAMPLE: HomeView = {
  updated: "14:36",
  gap: null,
  reading: false,
  waiting: 3,
  running: 4,
  // Oldest first, as the BBS gives them.
  waits: [
    {
      id: "plan-r3", repository: "web-shop", kind: "review", freshness: "fresh",
      title: "web-shop 首页改版计划 r3",
      context: "web-shop · 守门人已签 · 比 r2 多 2 个 issue", age: "1 小时前", since: null,
    },
    {
      id: "pr-4349", repository: "repo-harness", kind: "authorization", freshness: "fresh",
      title: "合并 PR #4349 · 席位信箱 PRD",
      context: "repo-harness · CI 通过", age: "40 分钟前", since: null,
      words: "在总控窗口里说「合并 #4349」",
    },
    {
      id: "q-21", repository: "repo-harness", kind: "question", question_id: "q-21", freshness: "fresh",
      title: "agy 先测共享 server，还是每个席位起私有 server？",
      context: "repo-harness #4350", age: "14 分钟前", since: null,
      choices: [{ id: "shared", label: "共享 server" }, { id: "private", label: "每席私有 server" }],
      answer: null,
    },
  ],
  repositories: [
    { id: "repo-harness", name: "repo-harness", state: "waits", count: 2, observed: null },
    { id: "byok-sdk", name: "byok-sdk", state: "active", count: 1, observed: null },
    { id: "fin-ui", name: "fin-ui", state: "active", count: 1, observed: null },
    { id: "web-shop", name: "web-shop", state: "waits", count: 1, observed: null },
    { id: "docs-site", name: "docs-site", state: "idle", count: null, observed: null },
  ],
  unreported: [],
};
