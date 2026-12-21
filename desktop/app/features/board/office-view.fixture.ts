import type { OfficeBuildingView, OfficeRoomView } from "./office-view";

// Sample data from the V3 design canvas (Progress, pixel office). Static UI only.
// Six floors; the listed rooms are lit and seat their workers, the rest are dark.
export const OFFICE_BUILDING_SAMPLE: OfficeBuildingView = {
  updated: "5 秒前",
  waiting: 3,
  busy: 6,
  stuck: 1,
  rooms: [
    { id: "repo-harness-4348", floor: 0, room: 0, repository: "repo-harness", title: "#4348 席位信箱", waiting: true, workers: ["codex", "claude", "codex", "pi"] },
    { id: "repo-harness-loose", floor: 0, room: 1, repository: "repo-harness", title: "零散 issue", waiting: false, workers: [] },
    { id: "byok-sdk-180", floor: 1, room: 0, repository: "byok-sdk", title: "#180 Bot 群组", waiting: false, workers: ["claude", "codex"] },
    { id: "fin-ui-70", floor: 2, room: 0, repository: "fin-ui", title: "#70 K 线工作台", waiting: false, workers: ["claude"] },
    { id: "aiphabee-40", floor: 3, room: 0, repository: "aiphabee", title: "#40 首页改版", waiting: true, workers: ["agy"] },
  ],
  empty: [{ floor: 4, repository: "AstroZi" }, { floor: 5, repository: "archctx" }],
  queue: [
    { id: "q-21", kind: "question", target: "repo-harness #4350" },
    { id: "pr-4349", kind: "authorization", target: "repo-harness #4349" },
    { id: "plan-r3", kind: "review", target: "aiphabee 首页改版 r3" },
  ],
  others: [],
};

export const OFFICE_ROOM_SAMPLE: OfficeRoomView = {
  repository: "repo-harness",
  title: "#4348 席位信箱",
  waiting: 2,
  gatekeeperPresent: true,
  desks: [
    {
      id: "d0", family: "codex", tag: "Codex #4350", title: "#4350 各家 agent 能力实测", doing: "在等你回答一个问题",
      state: "waiting", since: "40 分钟前",
      plan: [{ mark: "done", text: "测 Claude" }, { mark: "done", text: "测 Codex" }, { mark: "now", text: "测 agy" }, { mark: "later", text: "整理成一张表" }],
      question: {
        id: "q-21",
        text: "agy 先测共享 server，还是每个席位起私有 server？",
        choices: [{ id: "shared", label: "共享 server" }, { id: "private", label: "每席私有 server" }],
        answer: null,
      },
    },
    {
      id: "d1", family: "claude", tag: "Claude #4351", title: "#4351 信箱的设计和存储", doing: "在写存储表结构",
      state: "working", since: "1 小时前", question: null,
      plan: [{ mark: "done", text: "写设计文档" }, { mark: "now", text: "做信箱存储" }, { mark: "later", text: "开 PR" }],
    },
    {
      id: "d2", family: "codex", tag: "Codex #4352", title: "#4352 收发信和叫醒", doing: "刚收到总控回信，在先修叫醒 Codex",
      state: "woken", since: "1 小时前", question: null,
      plan: [{ mark: "done", text: "能收发信" }, { mark: "now", text: "能叫醒 Codex" }, { mark: "later", text: "开 PR" }],
    },
    {
      id: "d3", family: "pi", tag: "Pi #4353", title: "#4353 不打断的提问", doing: "测试没过，18 分钟没动静，快要换人接手",
      state: "stuck", since: "2 小时前", question: null,
      plan: [{ mark: "done", text: "读设计文档" }, { mark: "now", text: "问题卡的状态" }, { mark: "later", text: "重启后能接上" }],
    },
  ],
  things: [
    {
      id: "orchestrator", title: "总控", doing: "在给 #4352 回信：先修好叫醒 Codex，再开 PR", action: "chat",
      facts: [{ label: "在等你", value: "#4350 的答案" }, { label: "在忙", value: "3 人" }, { label: "下次巡查", value: "16:00" }],
    },
    {
      id: "mailbox", title: "信箱", doing: "把总控的回信送到 #4352，顺手叫醒它", action: "chat",
      facts: [
        { label: "11:46 总控 → #4352", value: "先修叫醒，再开 PR" },
        { label: "11:44 #4352 → 总控", value: "测试过了一半" },
        { label: "11:40 #4350 → 你", value: "有个问题问你" },
      ],
    },
    { id: "gatekeeper", title: "守门人在签新计划", doing: null, action: "chat",
      facts: [{ label: "签的是", value: "plan r9" }, { label: "签完", value: "就离开" }] },
    { id: "phone", title: "合并 #4349 等你点头", doing: null, action: "pane",
      facts: [{ label: "CI", value: "通过" }, { label: "怎么点头", value: "在总控窗口里说「合并 #4349」" }] },
    { id: "bench", title: "验收台", doing: null, action: null, facts: [{ label: "PR #4349", value: "等你同意合并" }] },
    { id: "batch", title: "这一批已验收 2 个", doing: null, action: null, facts: [{ label: "还能驮", value: "4 个" }] },
    { id: "door", title: "2 件事等你", doing: null, action: null,
      facts: [{ label: "问题 #4350", value: "回答一个问题" }, { label: "PR #4349", value: "同意合并" }] },
  ],
};

/** Rooms with a sample; the other rooms in the building have none, so they do not open. */
export const OFFICE_ROOM_SAMPLES: Readonly<Record<string, OfficeRoomView>> = {
  "repo-harness-4348": OFFICE_ROOM_SAMPLE,
};
