# repo-harness Workflow

The fenced text is the user-level workflow for adopted repositories.
[Install profiles](install-profiles.md#global-working-rules) describes host selection and recovery.

```md
# repo-harness Workflow

These rules apply only in a repository that has `.ai/harness/policy.json`. The rules of the repository win.

- Read-only research or diff-review helpers stay in Direct Development; multi-writer or persistent-queue work coordinates through the project PM and BBS workflow (`rh board`, `rh mail`).
- Do GitHub operations only with `gh`, `git` or the GitHub API. Never use browser clicks on github.com: the account can be banned.
- A red required check blocks a merge. `publication.acceptance_merge` `off` in the policy on the PR base stops agent merges. An explicit no-merge instruction always wins.
- Create task worktrees only at `/tmp/<repo>-wt-<slug>` (Windows: the OS temp directory).
- For a change to stored data or a published contract, use `rh project-profile show` as consumer evidence. The current Work Intent and owner decision determine whether to preserve, replace or retire it.
- Change architecture boundaries only through `repo-harness-architecture`, when it is installed.
- When useful, use `rh rules status --active` to inspect the optional `tasks/lessons.md` note. Current code and evidence override a lesson.
- Write documents in the language of `.ai/harness/policy.json#documentation.language`.
- Never satisfy a requirement with a substitute that only looks compliant. Name the deviation in the PR.
- For a reference document, run `rh docs show <id>`. `rh docs list` prints the ids.
```
