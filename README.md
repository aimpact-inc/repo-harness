<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Repo Harness carrot logo" width="96">

# Repo Harness

### The harness that grows

[![Latest release](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#quick-start)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#supported-hosts)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[Why it keeps getting better](#why-it-keeps-getting-better) · [Quick start](#quick-start) · [In the app](#where-to-find-it-in-the-app) · [How one change gets done](#how-one-change-gets-done) · [Under the app](#under-the-app) · [Usage guide](docs/usage.md) · [Changelog](docs/CHANGELOG.md)

</div>

---

<a href="https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.en.mp4"><img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/0-intro.en.webp" alt="Intro film, 46 seconds: a rough idea is planted, users say what is right, agents cut the roots that lead nowhere, and the carrot grows with every round" width="100%"></a>

<div align="center">

[Watch with sound (46 seconds)](https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.en.mp4)

</div>

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/1-cover.en.svg" alt="Turn a rough idea into a product people really need: a scribble under the ground becomes a sketched carrot, then a full-grown one that users love" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/2-bring-the-idea.en.svg" alt="Just bring the idea. No spec to write, agents still get what you mean: a seed is planted and three agents all picture the same carrot" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/3-users-show-you.en.svg" alt="Users show you what is right. Bring back what they say, and the product grows that way: the leaves lean toward users who stand in the sun" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/4-trial-and-error.en.svg" alt="Agents do the trial and error. You look at one picture, agents read the million tokens: under the ground, agents cut the roots that lead nowhere" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/5-better-with-use.en.svg" alt="Better with every use. Deep roots make it grow well: with each round of feedback the carrot has a deeper root and fuller leaves" width="100%">

## Why it keeps getting better

- **Say it once.** What you want and what you correct stays on the whiteboard. Agents
  read it before they start.
- **Never pay twice for the same dead end.** Ideas that hold up stay in the feature
  tree. Dropped ones keep their reason.
- **See the project without reading the code.** The architecture map shows what the
  code looks like now, to you and to the agents.
- **Start without setup work.** One command installs the app and connects it to the
  agents you already use.
- **Decide only what matters.** Direction, merge and release are yours, and each
  choice comes with its options and evidence.
- **In progress: Night Shift.** Agreed work that moves on while you rest.

## Quick start

### 1. Install the app

You need Git and at least one [supported agent](#supported-hosts) that is installed
and signed in.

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

1. Open **Repo Harness**. Choose **Open repository** for a project folder that you
   have, or **New project** to start from an empty one.
2. If the folder is new to Repo Harness, press **Set up and open**. The setup adds
   an `.ai` folder and a few `.gitignore` lines. Your code stays unchanged.
3. Choose the agent and the model for your PM. The app lists the ones that it
   finds on your computer.
4. Choose which agents write and review code, or press **Keep current preferences**.
5. Press **Start project introduction**. Read the message that the app prepares,
   change it if you want, and send it.

The PM reads the project, tells you what is already there and asks only for the
decisions that it needs.

You can start on your computer alone. The whiteboard, issues and pull requests need a
GitHub repository. When you want them, sign in to GitHub under **Tools**.

### Update or remove

Run the installer again to update. The app does not update itself. To remove what
Repo Harness added to your agents, preview with `rh uninstall --dry-run`, then run
`rh uninstall`. An installation from before 0.46.0 is set up again and not upgraded.
Your project files stay. The [usage guide](docs/usage.md#update-and-remove) has the
details.

## Where to find it in the app

| You want to | Open |
| --- | --- |
| See the goal and what is decided, and correct it in one sentence | **Whiteboard** |
| See what the product does for its users, and how far each feature is | **Whiteboard**, then the **feature tree** |
| Know what needs you, in all projects | **Home** |
| Talk with the PM of a project and follow its agents | The project in the sidebar |
| See where the work is | **Progress** |
| See how the code is built and what a change touches | **Architecture** |
| Read what the agents did and what was decided | **Conversation** and **Docs** |
| Choose agents and models, see the quota, repair the setup | **Environment** and **Tools** |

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
