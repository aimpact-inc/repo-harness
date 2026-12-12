# GitHub events push (optional, local host)

A Cloudflare Worker receives GitHub App webhooks, filters them in code, and forwards short `repo-harness.bot-event/v1` notices to the Bot routine webhook so the orchestrator avoids polling. Events are wake notices only; always read GitHub for state. The Worker never writes to GitHub.

`rh events install` is `remote_only` on the `cloud` install profile. Without it, a `gh`-only coordinator reads GitHub directly before each decision (`coordinator-gh.md` §8).

## Prerequisites

The owner prepares:

- A private ("Only on this account") GitHub App with an active placeholder webhook URL, read permissions (`Issues`, `Pull requests`, `Checks`, `Actions`, `Metadata`), and events (`Issues`, `Issue comment`, `Pull request`, `Pull request review`, `Pull request review comment`, `Check run`, `Workflow run`).
- The App private key outside every repository (never copied).
- `wrangler login` for the Cloudflare account, plus the Bot routine webhook URL and key (`docs/reference-configs/herdr-notify.md`).
- A dedicated GitHub login for the orchestrator: the Worker drops deliveries from that login (case-insensitive) so the orchestrator does not wake itself.

## Install

```sh
rh events install --app-id <id> --private-key <path> --orchestrator-login <login>
```

Each run replaces the config and rotates the webhook secret after owner approval for three steps: (1) deploy Worker/queue/KV to Cloudflare, (2) write Worker secrets, (3) set the App webhook URL and secret. Non-interactive bots run with `--non-interactive --yes` and `WEBHOOK_URL`/`WEBHOOK_KEY` in the environment (never pass `--webhook-key` in argv).

Install the App on target repositories from the printed link. Configure the Bot routine webhook on the timer host to pipe verified `issue.opened`, `issue.ci_repair`, `issue.edited`, and `issue.labeled` envelopes on stdin to `rh board advisor-timer event --repo <checkout-path>`.

## Events (`repo-harness.bot-event/v1`, `source: github`)

| `kind` | GitHub trigger | `data` |
|---|---|---|
| `issue.comment` | New issue comment starting with a protocol header (`templates.md`) | `number`, `url`, `header` |
| `issue.opened` / `issue.ci_repair` | New issue (title prefix `[CI repair]` selects `issue.ci_repair`) | `number`, `url` |
| `issue.edited` / `issue.labeled` | Issue edited or labeled | `number`, `url` |
| `pr.review` | Submitted PR review (empty `commented` reviews dropped) | `number`, `url`, `head_sha` |
| `pr.review_thread` | First comment of a new review thread | `number`, `url`, `head_sha` |
| `pr.review_reply` | Review thread reply starting with a protocol header | `number`, `url`, `head_sha`, `header` |
| `pr.pushed` | PR push (debounced 60 s per PR) | `number`, `url`, `head_sha` |
| `pr.merged`, `pr.closed` | PR closed | `number`, `url`, `head_sha` |
| `ci.pr` | Check run named `Required / CI` completed | `pull_requests`, `url`, `head_sha`, `conclusion` |
| `ci.main` | Push workflow run on default branch completed (cancelled dropped) | `branch`, `workflow`, `url`, `head_sha`, `conclusion` |

Deliveries from the orchestrator login and unfiltered events return HTTP 204. Always compare `head_sha` on `ci.pr` failures against the current PR head. KV replication (~60 s) and slow Bot replies (>5 s) can duplicate deliveries; keep handlers idempotent.

## Verify

1. App settings -> **Advanced** -> **Recent Deliveries**: expect HTTP 200 (sent), 202 (PR push queued), or 204 (filtered).
2. Post a protocol comment from a non-orchestrator login and confirm `issue.comment` arrives.
3. Inspect Worker errors with `wrangler tail repo-harness-github-events`.
4. Forward one verified `issue.opened` or `issue.edited` envelope to `rh board advisor-timer event --repo <checkout-path> --json` and confirm `{"ok":true,"accepted":true}`.

## Errors

| Status | Cause | Action |
|---|---|---|
| 401 | Signature mismatch (or delivery raced secret rotation) | Redeliver; reinstall if new deliveries also 401 |
| 500 | Missing Worker secret/login, or KV/queue write error | Check `wrangler tail`; reinstall if misconfigured, else redeliver |
| 502 | Bot webhook failed (queue retries 10× at 60 s) | Check Bot webhook, then redeliver |
| 400, 405, 413 | Not a GitHub delivery or >1 MiB | Check sender |

Exhausted queue retries drop the event without a GitHub record; orchestrator start reads and `rh board attention` (A12–A18) reconcile missed state.
