# Bot execution observation

The owner defines goals and required approval. A coordinating host selects bounded operations through its actual tools. Repo-harness records task and execution facts; an assigned Worker implements the task.

## Recover a lost response

Use the same authoritative task ID and role. Do not send again because a
response was lost. A lost response can mean the input was delivered.

Treat delivery as unknown. Use the herdr skill in the explicitly identified
session. Read the explicitly identified peer with `hc read <terminal>` to inspect its state. Empty scrollback does not prove that
delivery failed: the peer can accept the prompt and not show it yet. Never send
the same request again because the pane shows nothing. A resend can repeat
edits or side effects. Ask the same peer a status question that does not replay
the request, or hand the decision to the operator. Do not start a new executor
as a recovery step.

Terminal output is observation. It is not a result, completion evidence or
human approval. Keep candidate-bound validation and approval in their current
owners. Get the expected candidate HEAD from the controlling task, not from a
Bot's claim about which candidate passed.

Protected review and coding results stay with their domain readers
(`rh review collect`, `rh review publish` and the actual configured project PM executor). A missing, conflicting
or changing request fails closed. Inspect the same task.

## Integration limits

Herdr control trusts the local operator. Do not expose it as arbitrary remote shell.
No new Bot account, grant, credential or action approval is created here.
The configured project PM runs through its existing host executor. Dedicated PM CLI, PM MCP and standalone Bot dispatch adapters are retired; neither old authorization references nor a bridge packet restart them.

Use only current repo/action grants. A human name, a worker message or a nonempty authorization reference does not prove human consent. Bind a request to its actual subject and preserve its identity during reconciliation. Do not allocate a fresh request for unknown delivery. Native host authorization stays with the host and owner. A local tool installation does not prove remote access, event wake or permission. No Night Shift or autonomous publication authority is added here.
