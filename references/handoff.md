# Existing task recovery

This packaged reference supports recovery of an already accepted task. The general lifecycle and resume steps live in `rh docs show agentic-development-flow`, section When work stalls. Do not create a handoff or resume file, MCP bridge packet or a new task to recover an unknown result.

Read the existing issue, claim status, branch, exact head and PR. For retained claim-based coordination, a `repo-harness issue claim status` or `repo-harness handoff` comment is a record of the existing claim and successor, not proof of new authority. Verify the successor and current ownership before another writer starts. Never replay an uncertain effect. Commit, push, merge and deletion each keep their actual authorization boundaries.
