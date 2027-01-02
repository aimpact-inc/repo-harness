# runtime-harness/task-agent-host 架構文檔

## 3. P3:設計決策與不變量

### 3.1 必须保持的不变量

1. **Notify relay owns its terminal and install record.** `rh herdr notify install|start|uninstall` writes and reads the owner-only install record and `notify.env`; the relay runs as `rh-notify-relay` in an hc terminal with repo-harness labels (`src/effects/terminal/herdr-notify-install.ts`, `src/effects/terminal/notify-relay.ts`).
2. **Delivery follows labeled terminal events.** The relay reads the hc event stream, classifies blocked and done turns, and sends configured channel notifications without starting a model or exposing secret values (`src/effects/terminal/notify-relay.ts`).
3. **Peer-runtime guards action bodies.** The CLI root guards `herdr` and `events` with the `peer-runtime` selection before loading their action bodies (`src/cli/commands/herdr-actions.ts`, `src/cli/commands/events-actions.ts`). `events install` deploys the GitHub events Worker and publishes the App hook config through core publication.
4. **The review writer is retired.** The former review runner, OAR host, task-session writer and pre-prompt inbox are removed (#4359). Persisted task-session and workspace records keep their closeout readers under execution-primitives and workflow-state; the operator task execution view is removed.
5. **Shared event envelope.** The bot-event contract under `assets/herdr/github-events/` is owned by `component.execution-primitives.bot-event-contract`; this capability consumes it and defines no second envelope.

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| Notify relay runs as its own hc terminal process | Terminal completion events reach configured channels without the caller staying alive. Cost is a persistent labeled terminal that operators start and stop through `rh herdr notify`. |
| The herdr and events action bodies stay behind the peer-runtime guard | Core commands load no peer-runtime action module. Cost is an explicit selection or `rh update` when all plugins are recorded. |
| GitHub Events deployment uses core publication | The App hook config follows the same publication path as other hook configs. Cost is that deployment needs the explicit approval path. |

### 3.3 组件

| 组件 | 规模 | 职责 |
| --- | --- | --- |
| `component.task-agent-host.primary` | notify relay files | Owns the notify relay and its install record. |
| `component.task-agent-host.primary-cli` | `src/cli/commands/herdr-actions.ts` | Holds the guarded notify action bodies. |
| `component.task-agent-host.primary-assets` | `assets/herdr/**` except bot-event | Holds the hc event bridge assets. |
| `component.task-agent-host.events-cli` | `src/cli/commands/events-actions.ts` | Deploys the events Worker and publishes the App hook config. |

### 3.4 未決問題

- No open question is recorded for the notify relay and events command scope.
