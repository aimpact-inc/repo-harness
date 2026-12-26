<div align="center">

# repo-harness

### クラウドからエージェントを動かし、自分のマシンで実行し、PR をレビューする。

[![npm version](https://img.shields.io/npm/v/repo-harness.svg)](https://www.npmjs.com/package/repo-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.4.0-black.svg)](https://bun.sh)
[![Hosts](https://img.shields.io/badge/hosts-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](README.md#supported-hosts)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

</div>

`repo-harness`（`rh`）は、クラウドファーストのエージェント開発とローカルマシンをつなぐブリッジです。作業は Claude のクラウドスレッドから、多くはスマートフォンやタブレットで指示します。ローカルマシンはクラウドにないものを提供します。シークレット、ログイン済みのエージェント CLI（Claude、Codex、Antigravity、Pi）、そして計算資源です。GitHub issue と PR が両者の間でタスクを運びます。`rh` は CLI、hooks、skills のセットで、各変更は証跡付きの PR で終わり、人間は変更を受け入れるかどうかだけを判断します。

## インストール

前提条件: Git 作業ツリー、[Bun](https://bun.sh) ≥ 1.4.0（インストーラーが導入・更新します）、[`hc`](https://herdr.dev/)（herdr-core）。macOS/Linux は `bash`、Windows は Git for Windows が必要です。Node.js は不要です。詳細は [README.md](README.md#quick-start) を参照してください。

```bash
# 1. Install the CLI and user-level hook adapters
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

すでに Bun がある場合は `bunx -p repo-harness@latest rh install` を使えます。

`rh update --report-language follow` で、選択したホストのユーザーファイルに `global-working-rules` と `harness-workflow` を追加します。後者は `.ai/harness/policy.json` があるリポジトリだけに適用されます。リポジトリのルールが優先されます。個人の指示はマーカーの外に書き、`rh setup check` で各ホストを確認します。

`rh init` はリポジトリ直下の `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`package.json` を変更しません。ホストの更新後、`rh upgrade` で内容を確認してから `rh upgrade --apply` を実行します。登録済みの全ホストに両方のブロックがそろい、ファイルの内容が Git の HEAD とインデックスに一致する場合に限り、リリース済みのファイルまたは一致するセクションを削除します。

## 最初のコマンド

対象リポジトリのルートでプレビューし、次に適用します。

```bash
# 2. From the root of the repository you want to adopt: preview, then apply
rh init --dry-run   # reports every file it would write; writes nothing
rh init
```

初期化の最後に `=== Migration Report ===` と `--- External Tooling ---` が表示されます。ヘルパースクリプトはリポジトリにコピーせず、`rh run <helper>` で呼び出します。

## ドキュメント

このページは概要です。仕組み、設計原則、コマンド一覧、オペレーターコンソール、skills、対応ホストの全文は英語の [README.md](README.md) を参照してください。

- 導入詳細、アップグレード、アンインストール、hooks、MCP、メンテナー向け情報: [利用ガイド](docs/usage.md)
- リリース履歴: [`docs/CHANGELOG.md`](docs/CHANGELOG.md)

## ライセンス

MIT — [`LICENSE`](LICENSE) を参照してください。
