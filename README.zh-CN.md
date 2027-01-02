<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Repo Harness 胡萝卜标志" width="96">

# Repo Harness

### 可成长的 harness：从一个初步的想法开始，跟着用户的反馈长大。

[![最新版本](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![平台](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#快速开始)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#支持的-agent)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[它怎么成长](#它怎么成长) · [快速开始](#快速开始) · [App 里有什么](#app-里有什么) · [一个改动怎么做完](#一个改动怎么做完) · [App 底下](#app-底下) · [使用指南](docs/usage.md) · [更新记录](docs/CHANGELOG.md)

</div>

---

Repo Harness 是一个桌面 App，给用 AI agent 做产品的人用。它要做到的事很简单：让好几件开发工作同时往前走，又尽量少占你的注意力。

你不用先想清楚再开始。把初步的想法说出来，它会留在白板上。每个项目有一个 PM，它也是 agent，你在 App 里直接和它说话。PM 和写代码的 agent 都照着这块白板做事，所以它们明白你真正要什么，你也不用在每个对话里重讲一遍。

想法里有些只是假设。验证过的，会长进功能树，由 agent 做出来，交给真实的用户用。用户怎么说，又会改变下一个想法。产品就这样长起来，靠的是你自己的认知，和市场给你的反馈。

## 它怎么成长

```mermaid
flowchart LR
  You(["你的认知"]) --> Board["白板<br/><sub>想法 · 假设 · 没定的事</sub>"]
  Board -->|"验证过"| Tree["功能树<br/><sub>产品能为用户做什么</sub>"]
  Tree --> Build["agent 并行开发<br/><sub>几件事同时做</sub>"]
  Build --> Users(["真实用户"])
  Users -->|"反馈"| Board
```

1. **想法先上白板。** 只想到一半也可以告诉 PM。它会记成决定、假设，或者还没定的事。假设会写明什么情况能推翻它，没定的事会写明怎样才算定。
2. **让假设经过验证。** 有了依据，你也同意，PM 就提出把它放进功能树。证明不对的就放弃，原因会留下来。
3. **并行做出来。** 每个功能都写着用户能做什么、怎样算完成。PM 把它拆成任务，派给写代码的 agent。哪些已有、在做、没开始，功能树直接从 GitHub 读出来。
4. **把用户的话带回来。** 告诉 PM，或者写进 GitHub issue。PM 对照目标和功能树，提出该改什么，然后开始下一轮。

白板是一个 GitHub issue，功能树是仓库里的一个文件。换一个对话、换一个模型、换一个 agent，都从同一个地方接着做。它们和仓库一样公开。

> 第 4 步现在要靠你。Repo Harness 还不会自己收集用户反馈。

### 它需要你做什么

- **只看一个地方。** 首页列出所有项目里等你的事，很多问题点一下就答完。
- **一件事只说一遍。** 白板上哪里不对，点一下告诉 PM。它会改白板和受影响的任务，再告诉你哪些 agent 已经确认。
- **做决定，不用盯着。** agent 自己干活，也互相审查。到你这里的是带依据的建议。PM 不能合并、发布或部署。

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
| **白板** | 在一张图上看目标、决定、假设和没定的事，以及你上次看过之后改了什么。旁边就能和 PM 说话。切到**功能树**，看产品能做什么、每个功能到了哪一步。 |
| **首页** | 看所有项目里等你的事、卡住的事和今天合并的改动。 |
| **项目 PM** | 点侧栏里的项目。左边和 PM 说话，右边看替它干活的 agent。 |
| **进度** | 用列表、流水线，或所有项目的实时地图，看工作走到哪里。 |
| **架构** | 看代码是怎么搭起来的，一个想法或一个 PR 会碰到哪些模块。 |
| **对话**和**文档** | 看 agent 在终端里做了什么，读项目的规格和决定。 |
| **环境**和**工具** | 选 agent 和模型，看剩余额度，修好这台电脑上的配置。 |

从 **Bot** 切到 **Code**，就能直接用各个 agent 的终端。界面有中文和英文，有浅色和深色。读不到的东西会写明“未知”，不会当成零或已完成。

## 一个改动怎么做完

1. PM 写一个 GitHub issue，说清目标、限制和怎样算完成。
2. 一个 worker 接下来，在自己的分支和单独的工作目录里做，所以几个 worker 可以同时干活。做完开 PR。
3. 有风险的改动，由另一个 agent 审查。写代码的那个不会审自己。
4. PM 给出建议，你决定合并还是退回。

发布、生产部署、密码和密钥都归你管。agent 跑在你自己的电脑上，用你已经有的订阅。Repo Harness 自己没有托管服务。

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
