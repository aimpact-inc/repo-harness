import type { OfficeBuildingView, OfficeRoomView } from "./office-view";

// Sample data from the V3 design canvas (Progress, pixel office). Static UI only.
// Six floors; the floors with rooms are lit and seat their workers, the others say why they are dark.
export const OFFICE_BUILDING_SAMPLE: OfficeBuildingView = {
  updated: "5 秒前",
  waiting: 3,
  busy: 6,
  stuck: 1,
  partial: false,
  nextCheck: "16:00",
  floors: [
    {
      id: "repo-harness", repository: "repo-harness", state: "lit", waiting: false,
      rooms: [
        {
          id: "repo-harness-4348", title: "#4348 席位信箱", waiting: true,
          workers: [
            { family: "codex", state: "waiting" }, { family: "claude", state: "working" },
            { family: "codex", state: "woken" }, { family: "pi", state: "stuck" },
          ],
        },
        { id: "repo-harness-loose", title: "零散 issue", waiting: false, workers: [] },
      ],
    },
    {
      id: "byok-sdk", repository: "byok-sdk", state: "lit", waiting: false,
      rooms: [{
        id: "byok-sdk-180", title: "#180 Bot 群组", waiting: false,
        workers: [{ family: "claude", state: "working" }, { family: "codex", state: "working" }],
      }],
    },
    {
      id: "fin-ui", repository: "fin-ui", state: "lit", waiting: false,
      rooms: [{ id: "fin-ui-70", title: "#70 K 线工作台", waiting: false, workers: [{ family: "claude", state: "working" }] }],
    },
    {
      id: "aiphabee", repository: "aiphabee", state: "lit", waiting: false,
      rooms: [{ id: "aiphabee-40", title: "#40 首页改版", waiting: true, workers: [{ family: "agy", state: "working" }] }],
    },
    { id: "AstroZi", repository: "AstroZi", state: "idle", waiting: false, rooms: [] },
    { id: "archctx", repository: "archctx", state: "failed", waiting: false, rooms: [] },
  ],
  queue: [
    { id: "q-21", title: "#4350 有个问题", repository: "repo-harness" },
    { id: "pr-4349", title: "发布 · PR #4349", repository: "repo-harness" },
    { id: "hold-41", title: "停着等你 · #41", repository: "aiphabee" },
  ],
  more: [],
};

export const OFFICE_ROOM_SAMPLE: OfficeRoomView = {
  repository: "repo-harness",
  title: "#4348 席位信箱",
  waiting: 2,
  orchestrator: { family: "claude", tag: "Claude · 总控", stuck: false },
  gatekeeper: { family: "agy", tag: "agy · 守门人", stuck: false },
  unread: 2,
  desks: [
    {
      id: "d0", family: "codex", tag: "Codex #4350", title: "#4350 各家 agent 能力实测", doing: "在等你回答一个问题",
      state: "waiting", since: "40 分钟前", planRead: "刚刚",
      plan: [{ mark: "done", text: "测 Claude" }, { mark: "done", text: "测 Codex" }, { mark: "now", text: "测 agy" }, { mark: "later", text: "整理成一张表" }],
      question: {
        id: "q-21",
        text: "agy 先测共享 server，还是每个席位起私有 server？",
        choices: [{ id: "shared", label: "共享 server" }, { id: "private", label: "每席私有 server" }],
        words: null,
        answer: null,
      },
    },
    {
      id: "d1", family: "claude", tag: "Claude #4351", title: "#4351 信箱的设计和存储", doing: "在写存储表结构",
      state: "working", since: "1 小时前", planRead: "刚刚", question: null,
      plan: [{ mark: "done", text: "写设计文档" }, { mark: "now", text: "做信箱存储" }, { mark: "later", text: "开 PR" }],
    },
    {
      id: "d2", family: "codex", tag: "Codex #4352", title: "#4352 收发信和叫醒", doing: "刚收到总控回信，在先修叫醒 Codex",
      state: "woken", since: "1 小时前", planRead: "刚刚", question: null,
      plan: [{ mark: "done", text: "能收发信" }, { mark: "now", text: "能叫醒 Codex" }, { mark: "later", text: "开 PR" }],
    },
    {
      id: "d3", family: "pi", tag: "Pi #4353", title: "#4353 不打断的提问", doing: "测试没过，18 分钟没动静，快要换人接手",
      state: "stuck", since: "2 小时前", planRead: "刚刚", question: null,
      plan: [{ mark: "done", text: "读设计文档" }, { mark: "now", text: "问题卡的状态" }, { mark: "later", text: "重启后能接上" }],
    },
  ],
  things: [
    {
      id: "orchestrator", title: "Claude · 总控", doing: "在给 #4352 回信：先修好叫醒 Codex，再开 PR", action: "chat",
      facts: [{ label: "在等你", value: "#4350 的答案" }, { label: "在忙", value: "3 人" }, { label: "下次巡查", value: "16:00" }],
    },
    {
      id: "mailbox", title: "2 封信还没拆", doing: null, action: "chat", facts: [],
    },
    { id: "gatekeeper", title: "agy · 守门人", doing: "在审阅", action: null,
      facts: [{ label: "PR #4349", value: "席位信箱的计划" }] },
    { id: "phone", title: "合并 #4349 等你点头", doing: "在总控窗口里说「合并 #4349」", action: "pane", facts: [] },
    { id: "bench", title: "验收台", doing: null, action: null, facts: [{ label: "PR #4349", value: "等你同意合并" }] },
    { id: "batch", title: "这一批已验收 2 个", doing: null, action: null, facts: [{ label: "PR #4346", value: "提问的设计" }, { label: "PR #4347", value: "信箱的设计" }] },
    { id: "door", title: "2 件事等你", doing: null, action: null,
      facts: [{ label: "问题 #4350", value: "有个问题问你" }, { label: "PR #4349", value: "在总控窗口里说「合并 #4349」" }] },
  ],
};

/** Rooms with a sample; the other rooms in the building have none, so they do not open. */
export const OFFICE_ROOM_SAMPLES: Readonly<Record<string, OfficeRoomView>> = {
  "repo-harness-4348": OFFICE_ROOM_SAMPLE,
};
