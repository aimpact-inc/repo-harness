<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Repo Harness 胡萝卜标志" width="96">

# Repo Harness

### 可成长的 harness

[![最新版本](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![平台](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#快速开始)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#支持的-agent)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[为什么会越用越对](#为什么会越用越对) · [快速开始](#快速开始) · [在 App 里去哪找](#在-app-里去哪找) · [一个改动怎么做完](#一个改动怎么做完) · [App 底下](#app-底下) · [使用指南](docs/usage.md) · [更新记录](docs/CHANGELOG.md)

</div>

---

<a href="https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.zh.mp4"><img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/0-intro.zh.webp" alt="46 秒介绍视频：种下一个粗糙的想法，用户告诉你对不对，agent 剪掉走不通的根，每多一轮反馈，萝卜就长大一点" width="100%"></a>

<div align="center">

[看有声版（46 秒）](https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.zh.mp4)

</div>

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/1-cover.zh.svg" alt="把粗糙的想法，变成用户真正需要的产品：地下的一团涂鸦变成草图，再长成用户喜欢的大萝卜" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/2-bring-the-idea.zh.svg" alt="你只管提想法，不用写需求文档，agent 也懂你要什么：种下一颗种子，三个 agent 想到的是同一根萝卜" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/3-users-show-you.zh.svg" alt="用户告诉你对不对，把他们的意见和需求带回来，产品就往那边长：枝叶朝着阳光里的用户伸过去" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/4-trial-and-error.zh.svg" alt="试错和实现交给 agent，你看一张图，百万 token 的上下文交给 agent 去读：agent 在地下剪掉走不通的根" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/5-better-with-use.zh.svg" alt="越用越对，扎根扎得深，才长得好：每多一轮反馈，萝卜的根更深，叶子更茂盛" width="100%">

## 为什么会越用越对

- **话只说一遍。** 你要什么、改过什么，都留在白板上，agent 动手前先读它。
- **不为同一条死路花两次钱。** 站得住的想法留在功能树里，放弃的也记着原因。
- **不读代码也看得懂项目。** 架构图画出代码现在的样子，你和 agent 看的是同一张。
- **不用自己折腾配置。** 一条命令装好 App，接上你已经在用的 agent。
- **只在关键处拍板。** 方向、合并和发布由你定，选项和依据会先给你备好。
- **正在做：Night Shift。** 你休息的时候，说好的事继续往前走。

## 快速开始

### 1. 安装

需要 Git，以及至少一个装好并登录的[支持的 agent](#支持的-agent)。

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

1. 打开 **Repo Harness**。已有项目就点**打开仓库**，从零开始就点**新建项目**。
2. 如果这个文件夹第一次用 Repo Harness，点**初始化并打开**。它只加一个 `.ai` 文件夹和几行 `.gitignore`，不动你的代码。
3. 给 PM 选用哪个 agent 和模型。App 会列出你电脑上能用的。
4. 选谁来写代码、谁来审查，也可以点**保留当前偏好**。
5. 点**开始项目初始化**。App 会准备好第一条消息，你看一遍，想改就改，再发出去。

PM 会先读项目，告诉你已经有什么，只问那些需要你定的事。

只用自己的电脑也能开始。白板、issue 和 PR 要有 GitHub 仓库，需要时在**工具**里登录 GitHub。

### 更新和卸载

重新运行安装脚本就是更新，App 不会自己更新。要移除 Repo Harness 给 agent 加的东西，先用 `rh uninstall --dry-run` 预览，再运行 `rh uninstall`。0.46.0 之前的安装会重新装一遍，不做升级，你的项目文件会保留。细节见[使用指南](docs/usage.md#update-and-remove)。

## 在 App 里去哪找

| 你想 | 打开 |
| --- | --- |
| 看目标和已定的事，一句话就能改 | **白板** |
| 看产品能为用户做什么，每个功能到了哪一步 | **白板**里的**功能树** |
| 知道所有项目里哪些事等你 | **首页** |
| 和某个项目的 PM 说话，看它的 agent 干活 | 侧栏里的项目 |
| 看工作走到哪里 | **进度** |
| 看代码怎么搭起来，一个改动会碰到哪里 | **架构** |
| 读 agent 做了什么、定了什么 | **对话**和**文档** |
| 选 agent 和模型，看剩余额度，修好配置 | **环境**和**工具** |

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
