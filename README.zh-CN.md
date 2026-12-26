<div align="center">

# repo-harness

### 在云端驱动 agent，在自己的机器上运行，最后 review PR

[![npm version](https://img.shields.io/npm/v/repo-harness.svg)](https://www.npmjs.com/package/repo-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.4.0-black.svg)](https://bun.sh)
[![Hosts](https://img.shields.io/badge/hosts-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](README.md#supported-hosts)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

</div>

`repo-harness`（`rh`）是云端优先的 agent 开发与本地机器之间的桥梁。你在 Claude 云端线程里驱动工作，常常用手机或平板。本地机器提供云端没有的东西：你的密钥、已登录的 agent CLI（Claude、Codex、Antigravity、Pi）和算力。GitHub issue 和 PR 在两端之间承载任务。`rh` 是一套 CLI、hooks 和 skills，每个变更都以带证据的 PR 结束，人只做一件事：**决定是否接受变更。**

## 安装

前置条件：一个 Git working tree、[Bun](https://bun.sh) ≥ 1.4.0（安装脚本会自动安装或升级），以及用于宿主就绪检查的 [`hc`](https://herdr.dev/)（herdr-core）。macOS/Linux 需要 `bash`；Windows 需要 Git for Windows；不需要 Node.js。完整说明见 [README.md](README.md#quick-start)。

```bash
# 1. Install the CLI and user-level hook adapters
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

已有 Bun？直接运行 `bunx -p repo-harness@latest rh install`。

运行 `rh update --report-language follow`，将 `global-working-rules` 和 `harness-workflow` 写入所选宿主的用户级文件。后者只在有 `.ai/harness/policy.json` 的仓库中生效，仓库规则优先。个人指令放在标记之外。用 `rh setup check` 检查各宿主。

`rh init` 不会改动仓库根目录的 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md` 和 `package.json`。更新宿主后，用 `rh upgrade` 预览，再运行 `rh upgrade --apply`。只有各宿主的两个规则块都完整，且文件内容与 Git HEAD 和暂存区一致时，才会移除已发布的规则文件或匹配的章节。

## 第一条命令

在目标仓库根目录先预览，再应用：

```bash
# 2. From the root of the repository you want to adopt: preview, then apply
rh init --dry-run   # reports every file it would write; writes nothing
rh init
```

完成后会输出 `=== Migration Report ===` 变更摘要和 `--- External Tooling ---` 就绪检查。接着在仓库里打开 Claude、Codex 或 Pi，交给它一个 issue，hooks 会接管上下文与安全边界。

## 完整文档

本页是简要入口。英文 [README.md](README.md) 涵盖工作原理、设计原则、命令速查、Operator console、Skills 与支持宿主；安装细节、升级清理、验收 review、hooks、MCP 与维护者参考见 [使用指南](docs/usage.md)，变更记录见 [Changelog](docs/CHANGELOG.md)。

## 许可证

MIT — 见 [`LICENSE`](LICENSE)
