<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Repo Harness 胡萝卜标志" width="96">

# Repo Harness

### 一个桌面 App，带好你所有项目的 AI agent。

[![最新版本](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![平台](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#快速开始)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#支持的-agent)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[快速开始](#快速开始) · [App 里有什么](#app-里有什么) · [一件事怎么做完](#一件事怎么做完) · [App 底下](#app-底下) · [使用指南](docs/usage.md) · [更新记录](docs/CHANGELOG.md)

</div>

---

Repo Harness 是一个桌面 App，给同时用 coding agent 做好几个项目的人用。每个项目有自己的 PM，它也是一个 agent，你在 App 里直接和它说话。你说想要什么，PM 管计划、把活派给别的 agent，再告诉你结果。

agent 跑在你自己的电脑上，用你已经有的订阅。工作留在你的 GitHub issue 和 PR 里，别人也能核对。

- **先看到等你的事。** 首页列出所有项目里等你回答、等你决定的事。
- **纠正方向，不用盯代码。** 白板上有目标、已经定的和还没定的。哪里不对，点一下，告诉 PM。
- **知道现在在做什么。** 哪个 agent 在做哪件事，每个 PR 走到哪一步，都看得到。
- **最后由你决定。** PM 不能合并、发布或部署。

## 快速开始

### 1. 安装

需要 Git、已登录的 [GitHub CLI](https://cli.github.com/)，以及至少一个装好并登录的[支持的 agent](#支持的-agent)。

```bash
# macOS 和 Linux
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows（PowerShell），先装好 Git for Windows
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

安装脚本会校验下载的文件、装好 App，并把它接到你的 agent 上。它还会装上 `rh` 命令；如果电脑上没有 [Herdr](https://herdr.dev/) 的终端服务，也会一起补上，agent 就跑在里面。如果它提示要改 `PATH`，照着做。Codex 要你用 `/hooks` 同意之后，才会运行新的 hooks。

> macOS 上请用这条命令安装，不要从浏览器下载。App 还没有做苹果的公证，浏览器下载的版本会被系统拦住。

### 2. 打开第一个项目

1. 打开 **Repo Harness**，点**打开仓库**，选一个已经放在 GitHub 上的项目文件夹。
2. 如果这个文件夹第一次用 Repo Harness，点**初始化并打开**。它只加一个 `.ai` 文件夹和几行 `.gitignore`，不动你的代码。
3. 给 PM 选用哪个 agent 和模型。App 会列出你电脑上能用的。
4. 选谁来写代码、谁来审查，也可以保留当前设置。
5. 点**开始项目初始化**。App 会准备好第一条消息，你看一遍，想改就改，再发出去。

PM 会先读项目，告诉你已经有什么，再问你需要你定的事。

### 更新和卸载

重新运行安装脚本就是更新，App 不会自己更新。要移除 Repo Harness 给 agent 加的东西，先用 `rh uninstall --dry-run` 预览，再运行 `rh uninstall`。0.46.0 之前的安装会重新装一遍，不做升级，你的项目文件会保留。细节见[使用指南](docs/usage.md#update-and-remove)。

## App 里有什么

| 页面 | 你在这里做什么 |
| --- | --- |
| **首页** | 看所有项目里等你的事、哪些 agent 在忙或卡住、今天合并了什么。有选项的问题，点一下就答。也可以回放某一天记录下来的工作。 |
| **白板** | 在一张图上看项目的目标、决定、假设和没定的事。可以自己改目标，也可以点一个框去和 PM 说。切到**功能树**，看产品能为用户做什么、每个功能到了哪一步。 |
| **项目 PM** | 点侧栏里的项目。左边和 PM 说话，右边看替它干活的 agent。 |
| **对话** | 看终端里的 agent 说了什么、用了什么工具、改了哪些代码。 |
| **进度** | 用列表、流水线，或者所有项目的实时地图，看每个计划和任务走到哪里。 |
| **架构** | 看代码的模块、分层、流程和历史，以及一个 PR 碰到了哪些模块。 |
| **文档** | 读项目的产品规格和架构决定。 |
| **环境** | 看这台电脑上的 agent 配置哪里不对，并修好它。选 agent 和模型，看剩余额度和各台机器的负载。 |
| **工具** | 看你的 agent 有哪些 skill、sub-agent、MCP 和连接器，分整台电脑和单个项目。 |

窗口上方从 **Bot** 切到 **Code**，就能直接在 App 里并排使用各个 agent 的终端。界面有中文和英文，有浅色和深色。

新项目一开始没有白板、功能树和架构模型，对应的页面会告诉你怎么加。App 读不到的东西会写明“未知”，不会当成零或已完成。

## 一件事怎么做完

```mermaid
flowchart LR
  You["你<br/><sub>说想要什么</sub>"] --> PM["项目 PM<br/><sub>管计划</sub>"]
  PM --> Issue["GitHub issue<br/><sub>目标 · 限制 · 怎样算完</sub>"]
  Issue --> Worker["Worker<br/><sub>自己的分支和工作目录</sub>"]
  Worker --> PR["PR<br/><sub>改动 · 检查 · 风险</sub>"]
  PR --> Review["另一个 agent 审查<br/><sub>按风险决定</sub>"]
  Review --> Decide["你<br/><sub>合并或退回</sub>"]
  Review -. 结果 .-> PM
  PM -. 汇报或提问 .-> You
```

- **PM 负责协调。** 它写 issue、派 worker、安排审查、更新白板，自己不写代码。
- **一个 worker 做一个改动。** 它在自己的分支和单独的工作目录里做，做完开 PR。
- **审查由另一个 agent 来做。** 写代码的那个不会审自己。
- **最后由你决定。** PM 带着依据建议合并，合不合由你。发布、生产部署、密码和密钥也都归你。

从 App 里派出去的活，在这台电脑上跑。issue 和 PR 都在 GitHub 上，所以换一个会话、换一个 agent，不靠旧聊天也能接着做。Repo Harness 自己没有托管服务。

## 支持的 agent

| Agent | 写代码 | 审查 | 怎么接入 |
| --- | --- | --- | --- |
| **Claude Code** | 可以 | 可以 | 用户级 hooks 和 skills |
| **Codex** | 可以 | 可以 | 用户级 hooks 和 skills，要用 `/hooks` 同意 |
| **Antigravity** | 可以 | 做后备 | 用户级 hooks 和 skills，先运行 `rh install --target antigravity` |
| **Pi** | 可以 | 可以 | Pi 的 Repo Harness 扩展包 |

哪些 agent 和模型能当 PM，App 会按实际找到的列出来。每个 agent 的权限和登录都由它自己管，Repo Harness 不改。

桌面 App 支持 macOS（Apple 芯片和 Intel）、Windows（x64）和 Linux（x64）。Linux arm64 目前[只有命令行版](docs/usage.md#install-in-depth)。

## App 底下

用 App 不需要看这一节。想写脚本、不开窗口使用，或者想改 Repo Harness 的人再看。

| 部分 | 做什么 |
| --- | --- |
| **`rh`** | App 背后用的命令行，App 自带一份。 |
| **Hooks** | 把项目背景和消息带给 agent，不拦命令，也不拦文件修改。 |
| **席位（Seats）** | 写代码和审查的 agent，每个都跑在 Herdr 终端里，用你选的模型。 |
| **Skills** | 教 agent 做某件事的说明，例如维护功能树。 |
| **仓库里的文件** | 有 `.ai/harness/policy.json` 的仓库才启用 Repo Harness，别的仓库里 hooks 不出声。 |

| 想做什么 | 运行 |
| --- | --- |
| 检查这台电脑 | `rh doctor` · `rh setup check` |
| 在终端里初始化仓库 | 先 `rh init --dry-run`，再 `rh init` |
| 看剩余额度 | `rh quota` |
| 看能用来写代码和审查的模型 | `rh seats pool` |
| 验收和检查都允许时合并 | `rh publication merge` |
| 在 Claude 云端会话里装命令行 | `rh install --target claude --profile cloud` |
| 列出所有命令 | `rh commands --json` |

云端会话里没有本机的 agent。它处理 issue 和 PR，本机的活留给你的电脑。见[安装配置](docs/reference-configs/install-profiles.md#cloud-profile)。

## 更多文档

除这一页外，文档目前是英文。

| 主题 | 在哪里 |
| --- | --- |
| 安装、更新、卸载的细节，命令，agent 之间的消息 | [使用指南](docs/usage.md) |
| 桌面版的安装、打包和开发 | [Desktop](desktop/README.md) |
| agent 怎么计划、动手、验证和交付 | [工程流程](docs/reference-configs/agentic-development-flow.md) |
| 白板和功能树 | [白板](docs/reference-configs/whiteboard.md) · [功能树](docs/reference-configs/feature-tree.md) |
| 产品做什么，不做什么 | [产品规格](docs/spec.md) |
| 参与开发 | [英文 README](README.md#contributing) |

## 许可证

MIT，见 [`LICENSE`](LICENSE)。
