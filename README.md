<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Repo Harness carrot logo" width="96">

# Repo Harness

### One desktop app to direct AI agents across all your projects.

[![Latest release](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#quick-start)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#supported-hosts)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[Quick start](#quick-start) · [The app](#the-app) · [How work gets done](#how-work-gets-done) · [Under the app](#under-the-app) · [Usage guide](docs/usage.md) · [Changelog](docs/CHANGELOG.md)

</div>

---

Repo Harness is a desktop app for a person who runs coding agents on more than
one project. Each project has its own PM, an agent that you talk to in the app.
You say what you want. The PM keeps the plan, gives the work to other agents and
tells you what came back.

The agents run on your computer, with the subscriptions that you already have.
The work stays in your GitHub issues and pull requests, where other people can
check it.

- **See what needs you.** Home lists the questions and decisions that wait for
  you in all your projects.
- **Correct the direction, not the code.** The whiteboard shows the goal, what is
  decided and what is still open. Press the part that is wrong and tell the PM.
- **Know what is happening.** See which agent works on which task, and how far
  each pull request is.
- **Keep the last word.** The PM cannot merge, release or deploy. You decide.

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
| **Home** | See what waits for you in all projects, which agents are busy or stuck, and what was merged today. Answer a question with one press when it has choices. Replay the recorded work of a day. |
| **Whiteboard** | See the goal, the decisions, the assumptions and the open questions of a project as one map. Change the goal, or quote a box to the PM. Switch to the **feature tree** to see what the product does for its users and how far each feature is. |
| **Project PM** | Press a project in the sidebar. Talk with its PM at the left and follow the agents that work for it at the right. |
| **Conversation** | Read the messages, tool steps and code changes of the agents that run in a terminal. |
| **Progress** | Follow each plan and its tasks as a list, on a production line or as a live map of all your projects. |
| **Architecture** | See the modules, layers, flows and history of the code, and which modules a pull request touches. |
| **Docs** | Read the product spec and the architecture decisions of the project. |
| **Environment** | See what is wrong with the agent setup on this computer and repair it. Choose the agents and models, and see the quota that is left and the load of your machines. |
| **Tools** | See the skills, sub-agents, MCP servers and connectors that your agents have, for the computer and for one project. |

Switch from **Bot** to **Code** at the top of the window to work in the terminals
of your agents, side by side, without leaving the app. The app is in English and
Chinese, in light and dark.

A new project has no whiteboard, feature tree or architecture model yet. Each page
says how to add the one that it shows. When the app cannot read something, it shows
that as unknown and not as zero or done.

## How work gets done

```mermaid
flowchart LR
  You["You<br/><sub>say what you want</sub>"] --> PM["Project PM<br/><sub>keeps the plan</sub>"]
  PM --> Issue["GitHub issue<br/><sub>goal · limits · done when</sub>"]
  Issue --> Worker["Worker<br/><sub>own branch and worktree</sub>"]
  Worker --> PR["Pull request<br/><sub>changes · checks · risk</sub>"]
  PR --> Review["Another agent reviews<br/><sub>when the risk needs it</sub>"]
  Review --> Decide["You<br/><sub>merge or send back</sub>"]
  Review -. result .-> PM
  PM -. report or question .-> You
```

- **The PM coordinates.** It writes issues, starts workers and reviews, and keeps
  the whiteboard up to date. It writes no code.
- **A worker makes one change.** It works on its own branch, in its own copy of
  the repository, and opens a pull request.
- **Another agent reviews.** The agent that wrote the code never reviews it.
- **You decide.** The PM recommends a merge with its evidence, and you make it.
  Releases, production deployments, passwords and keys also stay with you.

Work that you start in the app runs on this computer. GitHub keeps the issues and
the pull requests, so a new session or another agent can continue without the old
chat. Repo Harness has no hosted service of its own.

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
