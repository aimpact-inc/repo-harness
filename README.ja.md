<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Repo Harness のニンジンのロゴ" width="96">

# Repo Harness

### 育つハーネス

[![Latest release](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#クイックスタート)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#対応エージェント)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[使うほど良くなる理由](#使うほど良くなる理由) · [クイックスタート](#クイックスタート) · [アプリのどこを見るか](#アプリのどこを見るか) · [一つの変更ができるまで](#一つの変更ができるまで) · [対応エージェント](#対応エージェント)

</div>

---

<a href="https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.en.mp4"><img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/0-intro.en.webp" alt="46 秒の紹介動画（英語）：粗いアイデアを植え、ユーザーが正しいかを教え、agent が行き止まりの根を切り、ニンジンは一巡ごとに育つ" width="100%"></a>

<div align="center">

[音声付きで見る（英語、46 秒）](https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.en.mp4)

</div>

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/1-cover.ja.svg" alt="粗いアイデアを、本当に必要とされる製品へ。地中の落書きが下書きになり、ユーザーに喜ばれる大きなニンジンに育つ" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/2-bring-the-idea.ja.svg" alt="アイデアを出すだけ。仕様書がなくても、エージェントに意図が伝わる。種を一つ植えると、三つのエージェントが同じニンジンを思い浮かべる" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/3-users-show-you.ja.svg" alt="正解はユーザーが教える。声とニーズを持ち帰れば、製品はそちらへ育つ。葉は日の光の中にいるユーザーのほうへ伸びる" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/4-trial-and-error.ja.svg" alt="試行錯誤はエージェントに。あなたは一枚の絵を見る。100万トークンは任せる。エージェントが地中で行き止まりの根を切る" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/5-better-with-use.ja.svg" alt="使うほど良くなる。根が深いほど、よく育つ。フィードバックのたびに根は深く、葉は豊かになる" width="100%">

## 使うほど良くなる理由

- **一度言えば十分。** 望むことも直したことも、ホワイトボードに残ります。エージェントは作業の前にそれを読みます。
- **同じ行き止まりに二度お金を使わない。** 確かなアイデアは機能ツリーに残り、やめたものには理由が残ります。
- **コードを読まなくてもプロジェクトが分かる。** アーキテクチャ図は今のコードの姿を示します。あなたもエージェントも同じ図を見ます。
- **面倒な設定なしで始められる。** コマンド一つでアプリが入り、今使っているエージェントにつながります。
- **大事なことだけを決める。** 方向、マージ、リリースはあなたが決めます。選択肢と根拠は先にそろえます。
- **開発中：Night Shift。** 休んでいる間も、合意した作業が前に進みます。

## クイックスタート

### 1. アプリを入れる

必要なのは Git と、インストールとログインが済んだ[対応エージェント](#対応エージェント)一つ以上です。

```bash
# macOS と Linux
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows（PowerShell）。先に Git for Windows を入れてください
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

インストーラーはダウンロードしたファイルを検証し、アプリを入れ、エージェントにつなぎます。`rh` コマンドも入ります。エージェントを動かす [Herdr](https://herdr.dev/) のターミナルサービスがなければ、それも入れます。`PATH` の案内が出たら、そのとおりにしてください。Codex は、`/hooks` で承認するまで新しい hooks を実行しません。

> macOS ではブラウザーからダウンロードせず、このコマンドを使ってください。アプリはまだ Apple の公証を受けていないため、ブラウザーで落としたものは macOS に止められます。

### 2. 最初のプロジェクトを開く

アプリの表示は英語と中国語です。下のボタン名は英語表示のものです。

1. **Repo Harness** を開きます。手元のプロジェクトは **Open repository**、ゼロから始めるなら **New project** を選びます。
2. Repo Harness を初めて使うフォルダーなら **Set up and open** を押します。加わるのは `.ai` フォルダーと `.gitignore` の数行だけで、コードは変わりません。
3. PM に使うエージェントとモデルを選びます。パソコンで見つかったものが並びます。
4. コードを書く担当とレビューする担当を選びます。今のままでよければ **Keep current preferences** を押します。
5. **Start project introduction** を押します。用意されたメッセージを読み、必要なら直して送ります。

PM はプロジェクトを読み、すでにあるものを伝え、あなたの判断が要ることだけを尋ねます。

自分のパソコンだけでも始められます。ホワイトボード、issue、プルリクエストには GitHub リポジトリが必要です。使うときに **Tools** から GitHub にログインしてください。

### 更新と削除

更新するには、インストーラーをもう一度実行します。アプリは自動では更新されません。エージェントに加えたものを外すには、`rh uninstall --dry-run` で確かめてから `rh uninstall` を実行します。0.46.0 より前のものは、更新ではなく入れ直しになります。プロジェクトのファイルは残ります。詳しくは[利用ガイド](docs/usage.md#update-and-remove)（英語）へ。

## アプリのどこを見るか

| したいこと | 開く場所 |
| --- | --- |
| 目標と決まったことを見て、一言で直す | **Whiteboard** |
| 製品がユーザーに何をできるか、各機能がどこまで進んだかを見る | **Whiteboard** の **feature tree** |
| 全プロジェクトで自分を待っていることを知る | **Home** |
| プロジェクトの PM と話し、エージェントの動きを追う | サイドバーのプロジェクト |
| 作業がどこまで進んだかを見る | **Progress** |
| コードの組み立てと、変更が触れる範囲を見る | **Architecture** |
| エージェントがしたことと、決まったことを読む | **Conversation**と**Docs** |
| エージェントとモデルを選び、残りの利用枠を見て、設定を直す | **Environment**と**Tools** |

**Bot** から **Code** に切り替えると、エージェントのターミナルで直接作業できます。読み取れないものは「不明」と表示し、ゼロや完了とは扱いません。

## 一つの変更ができるまで

1. PM が GitHub issue を書きます。目標、制約、完了の条件が入ります。
2. 担当のエージェントが受け取り、自分のブランチと自分用の作業コピーで進めます。だから複数のエージェントが同時に進められます。終わるとプルリクエストを開きます。
3. リスクに応じて、別のエージェントがレビューします。書いた本人はレビューしません。
4. PM が勧める対応を示し、あなたがマージするか差し戻します。

リリース、本番へのデプロイ、パスワード、鍵はあなたの手元に残ります。エージェントはあなたのパソコンで、すでにお持ちの契約を使って動きます。Repo Harness 自体のホスティングサービスはありません。

## 対応エージェント

| エージェント | コードを書く | レビュー | つなぎ方 |
| --- | --- | --- | --- |
| **Claude Code** | はい | はい | ユーザー単位の hooks と skills |
| **Codex** | はい | はい | ユーザー単位の hooks と skills。`/hooks` で承認 |
| **Antigravity** | はい | 予備として | `rh install --target antigravity` の後、ユーザー単位の hooks と skills |
| **Pi** | はい | はい | Pi 用の Repo Harness パッケージ |

PM になれるエージェントとモデルは、アプリが見つけたものを表示します。権限とログインは各エージェントのもので、Repo Harness は変えません。

デスクトップアプリは macOS（Apple シリコンと Intel）、Windows（x64）、Linux（x64）で動きます。Linux arm64 は[コマンドラインのみ](docs/usage.md#install-in-depth)です。

## さらに詳しく

以下は英語です。

- コマンドライン、hooks、クラウドのセッション: [README.md](README.md#under-the-app)
- インストールの詳細とコマンド: [利用ガイド](docs/usage.md)
- 開発に参加する: [Contributing](README.md#contributing)
- 更新履歴: [`docs/CHANGELOG.md`](docs/CHANGELOG.md)

## ライセンス

MIT。[`LICENSE`](LICENSE) を参照してください。
