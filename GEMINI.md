# repo-harness

RH provides only state, tools and facts. State shows where the project stands and where it is going. Tools perform requested operations. Facts report what the sources show, including failures and unknowns. Reduce the attention users must spend to keep up. Users and agents decide what to do. RH is neither an agent nor a runtime.

## RH responsibility
- Claude Code, Codex and Antigravity own runtime security. Do not police model turns, infer intent from text, parse arbitrary shell commands or add a second sandbox. Do not require proof of equivalent runtime defenses.
- Name the RH action and its contract before adding a check or blocking review. Protect RH's own file operations, credentials and publications. Keep ordinary paths, IDs and links readable. Do not treat a local view as a public post.
- Count review rounds per objective across replacement PRs. After three, stop and record the risk. Resume only on a recorded change of scope or design. Never convert a stop to a PASS. See [review rules](assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds).

Follow [AGENTS.md](AGENTS.md) for the repository workflow, owner decisions, required checks and writing rules.
