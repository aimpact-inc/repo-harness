<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Repo Harness carrot logo" width="96">

# Repo Harness

### A harness that grows. Start with a rough idea, and let your users shape the rest.

[![Latest release](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#quick-start)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#supported-hosts)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[How it grows](#how-it-grows) · [Quick start](#quick-start) · [The app](#the-app) · [How one change gets done](#how-one-change-gets-done) · [Under the app](#under-the-app) · [Usage guide](docs/usage.md) · [Changelog](docs/CHANGELOG.md)

</div>

---

Repo Harness is a desktop app for people who build products with AI agents. Its
aim is simple: move several pieces of work forward at the same time, and ask for as
little of your attention as possible.

You do not need a finished plan. Say what you think so far, and it goes onto a
whiteboard that stays. Each project has a PM, an agent that you talk to in the app.
The PM and the coding agents work from that whiteboard, so they know what you really
want and you do not have to explain it again in each chat.

An idea that proves right becomes part of the feature tree. The agents build it, real
people use it, and what they say changes the next idea. The product grows from two
things: what you understand, and what the market tells you.

## How it grows

```mermaid
flowchart LR
  You(["What you understand"]) --> Board["Whiteboard<br/><sub>ideas · assumptions · open questions</sub>"]
  Board -->|"proves right"| Tree["Feature tree<br/><sub>what the product does for its users</sub>"]
  Tree --> Build["Agents build<br/><sub>several tasks at the same time</sub>"]
  Build --> Users(["Real users"])
  Users -->|"feedback"| Board
```

1. **Put the idea on the whiteboard.** Tell the PM what you have in mind, also when it
   is half an idea. The PM writes it down as a decision, an assumption or an open
   question. An assumption says what would prove it wrong. An open question says what
   would settle it.
2. **Let it prove itself.** When the evidence is there and you agree, the PM proposes
   the change to the feature tree. An idea that turns out wrong is dropped, and the
   reason stays.
3. **Build it in parallel.** A feature says what a user can do and when it counts as
   done. The PM turns it into tasks and gives them to coding agents. The tree shows
   what is shipped, in work or not started, read from GitHub.
4. **Bring back what users say.** Tell the PM, or put it in a GitHub issue. The PM
   compares it with the goal and the tree, and proposes what to change. Then the next
   round starts.

The whiteboard is a GitHub issue and the feature tree is a file in your repository. A
new chat, another model or another agent starts from the same place. Both are as
public as the repository.

> Step 4 needs you today. Repo Harness does not collect feedback from your users by
> itself.

### What it asks of you

- **One place to look.** Home shows what waits for you in all projects. Many questions
  take one press.
- **Say it once.** Press the part of the whiteboard that is wrong and tell the PM. It
  corrects the board and the tasks that depend on it, and tells you which agents have
  confirmed the change.
- **Decide, do not supervise.** The agents work and review each other's changes. You
  get a recommendation with its evidence. The PM cannot merge, release or deploy.

## Quick start

### 1. Install the app

You need Git, the [GitHub CLI](https://cli.github.com/) signed in to your account,
and at least one [supported agent](#supported-hosts) that is installed and signed in.

```bash
# macOS and Linux
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows (PowerShell). Install Git for Windows first.
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

The installer checks the download, installs the app and connects it to your
agents. It also adds the `rh` command and, if it is missing, the terminal service
of [Herdr](https://herdr.dev/) that runs the agents. If it prints a `PATH`
instruction, follow it. Codex runs the new hooks only after you approve them with
`/hooks`.

> On macOS, use this command and not a download from the browser. The app is not
> notarized yet, so macOS blocks the browser download.

### 2. Open your first project

1. Open **Repo Harness** and choose **Open repository**. Select the folder of a
   project that is on GitHub.
2. If the folder is new to Repo Harness, press **Set up and open**. The setup adds
   an `.ai` folder and a few `.gitignore` lines. Your code stays unchanged.
3. Choose the agent and the model for your PM. The app lists the ones that it
   finds on your computer.
4. Choose which agents write and review code, or keep the current settings.
5. Press **Start project introduction**. Read the message that the app prepares,
   change it if you want, and send it.

The PM reads the project, tells you what is already there and asks for the
decisions that it needs.

### Update or remove

Run the installer again to update. The app does not update itself. To remove what
Repo Harness added to your agents, preview with `rh uninstall --dry-run`, then run
`rh uninstall`. An installation from before 0.46.0 is set up again and not upgraded.
Your project files stay. The [usage guide](docs/usage.md#update-and-remove) has the
details.

## The app

| Page | What you do there |
| --- | --- |
| **Whiteboard** | See the goal, the decisions, the assumptions and the open questions as one map, and what changed since you last looked. Talk with the PM beside it. Switch to the **feature tree** to see what the product does and how far each feature is. |
| **Home** | See what waits for you in all projects, what is stuck and what was merged today. |
| **Project PM** | Press a project in the sidebar. Talk with its PM at the left and follow its agents at the right. |
| **Progress** | Follow the work as a list, a production line or a live map of all projects. |
| **Architecture** | See how the code is built, and which modules an idea or a pull request touches. |
| **Conversation** and **Docs** | Read what the agents did in their terminals, and the specs and decisions of the project. |
| **Environment** and **Tools** | Choose agents and models, see the quota that is left, and repair the setup of this computer. |

Switch from **Bot** to **Code** to work in the terminals of your agents. The app is in
English and Chinese, in light and dark. When it cannot read something, it shows that
as unknown and not as zero or done.

## How one change gets done

1. The PM writes a GitHub issue with the goal, the limits and when it counts as done.
2. A worker takes it. It works on its own branch, in its own copy of the repository, so
   several workers can run at the same time. It opens a pull request.
3. When the risk needs it, another agent reviews. The agent that wrote the code never
   reviews it.
4. The PM recommends what to do, and you merge or send it back.

Releases, production deployments, passwords and keys stay with you. The agents run on
your computer, with the subscriptions that you already have. Repo Harness has no
hosted service of its own.

## Supported hosts

| Agent | Writes code | Reviews | Connected through |
| --- | --- | --- | --- |
| **Claude Code** | Yes | Yes | User-level hooks and skills |
| **Codex** | Yes | Yes | User-level hooks and skills. Approve the hooks with `/hooks` |
| **Antigravity** | Yes | As backup | User-level hooks and skills, after `rh install --target antigravity` |
| **Pi** | Yes | Yes | The Repo Harness package for Pi |

The app shows the agents and models that it finds and that can act as the PM. Each
agent keeps its own permissions and sign-in. Repo Harness does not change them.

The Desktop app runs on macOS (Apple silicon and Intel), Windows (x64) and Linux
(x64). Linux on arm64 has [the command line only](docs/usage.md#install-in-depth).

## Under the app

You do not need this part to use the app. It is for people who want to script
Repo Harness, use it without a window or change it.

| Part | What it does |
| --- | --- |
| **`rh`** | The command line that the app uses. The app brings its own copy. |
| **Hooks** | Give an agent the project context and its messages. They do not block commands or file edits. |
| **Seats** | The workers and reviewers. Each one is an agent in a Herdr terminal with a chosen model. |
| **Skills** | Instructions that teach an agent a task, for example to keep the feature tree. |
| **Repository files** | `.ai/harness/policy.json` turns Repo Harness on for a repository. Hooks stay silent in the others. |

| To do this | Run |
| --- | --- |
| Check this computer | `rh doctor` · `rh setup check` |
| Set up a repository from a terminal | `rh init --dry-run`, then `rh init` |
| See the quota that is left | `rh quota` |
| See the models for workers and reviewers | `rh seats pool` |
| Merge when acceptance and checks allow it | `rh publication merge` |
| Install the command line in a Claude cloud session | `rh install --target claude --profile cloud` |
| List every command | `rh commands --json` |

A cloud session has no local agents. It works on issues and pull requests and
leaves local work to your computer. See
[install profiles](docs/reference-configs/install-profiles.md#cloud-profile).

## Documentation

| Topic | Where |
| --- | --- |
| Install, update and remove in depth, commands, messages between agents | [Usage guide](docs/usage.md) |
| Desktop installation, packages and development | [Desktop](desktop/README.md) |
| How agents plan, work, verify and deliver | [Engineering workflow](docs/reference-configs/agentic-development-flow.md) |
| Whiteboard and feature tree | [Whiteboard](docs/reference-configs/whiteboard.md) · [Feature tree](docs/reference-configs/feature-tree.md) |
| Plugins and the cloud profile | [Install profiles](docs/reference-configs/install-profiles.md) |
| Hooks | [Hook operations](docs/reference-configs/hook-operations.md) |
| Merge policy and external Bots | [Control Bot boundary](docs/control-bot-boundary.md) |
| What the product is for, and what it is not | [Product spec](docs/spec.md) |

## Contributing

```bash
git clone https://github.com/aimpact-inc/repo-harness.git
cd repo-harness && bun install --frozen-lockfile
bun run check:ci   # the same checks as CI
```

The app is in [`desktop/`](desktop/README.md), the command line in `src/`. A pull
request that changes behavior adds one
[changelog fragment](docs/changelog.d/README.md). The
[maintainer reference](docs/usage.md#maintainer-reference) covers releases.

Repo Harness builds on [Herdr](https://herdr.dev/) for terminals,
[NSH](https://github.com/longbridge/nsh) for the desktop app and ArchContext for
the architecture model.

## Release & license

- npm: `repo-harness@0.47.0` · workflow stamp `repo-harness@0.47.0+template@0.47.0`
- History: [`docs/CHANGELOG.md`](docs/CHANGELOG.md)
- License: MIT — see [`LICENSE`](LICENSE)
