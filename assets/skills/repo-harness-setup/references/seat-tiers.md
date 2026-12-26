# Setup Mode: Worker Tiers

Use when `rh setup check` gives the action `seats.tiers`, when dispatch refuses
with `seat_tiers_not_configured`, or when the user asks to set up or change the
workers. The result is the owner's table of models for four lists. The table
applies to all repositories of this user.

## Authority

- The owner decides the table. You propose it, and you write it only after the
  owner confirms it.
- Write with `rh seats tiers` only. Never edit `~/.repo-harness/config.json`.
- Do not read or change a credential. When a provider is signed out, name it and
  let the owner sign in.

## The lists

| List | Work |
|---|---|
| `deep` | Root-cause tracing across files, cross-boundary design, work that converges only by exploration |
| `normal` | Bounded work with closed decisions |
| `fast` | Deterministic work in one module, at most 10 files, with a clear check |
| `frontend` | UI work |

A model can be in more than one list, with a different effort. Each entry has a
priority: 1 is first, and equal numbers are allowed. Dispatch first uses the
accounts that have share of their weekly quota left today, then the priority. So
the priority is the order for the time when no subscription has share left.

## Worker guidance

Propose one `harness` per worker seat, including seats in `unrouted`. Keep the
owner's existing choices unless the owner confirms a change. The tier decides
which work the seat gets. The harness controls only the start brief. Choose it
for the model's ability to plan and check work. Pi can run models of either kind.

| Example seats | Proposed harness | Reason |
|---|---|---|
| `worker-opus-*`, `worker-astra-*`, `worker-sonnet-medium` | `lean` | These models plan their own work. The brief needs no extra steps. |
| `worker-neon-xhigh`, `worker-neon-high`, `worker-pi-neon-xhigh` | `lean` (tentative) | There are no comparison data. Propose `guided` if fix rounds increase. |
| `worker-deepseek-flash-high`, `worker-pi-helium-xhigh`, `worker-helium-xhigh`, GLM seats | `guided` | These lighter models get explicit steps to trace, edit, ask and stop. |

Use the same choice in every list that names the seat. A seat without a choice
runs as `guided`. The `seat-tiers` check names it until the owner sets a value.

## Steps

1. Read the models: `rh seats pool --json`. Use the entries of `models` with
   the `status` `available`. Each entry names the runtime, the model id, the
   efforts and the quota account.
2. Read the present lists: `rh seats tiers --json`. Keep the `config_revision`.
3. Sort the models. Take the strength of a model from what you know about it, and
   use these rules:
   - Do not place a model that you do not know, and no model with
     `known: false`. List it for the owner.
   - Prefer models of different quota accounts in one list, so that one empty
     account does not stop the list.
   - Give subscription models and gift quota a place where they can do the work.
     A model that costs money for each call goes behind them, unless the owner
     says otherwise.
   - A model that the owner allows only as a fallback gets the largest number of
     its list. Do the same for GLM models, as the role seat lists do.
   - A list can stay empty when no model fits. Dispatch then refuses its tasks.
4. Show the owner one table with columns for list, priority, model, effort,
   quota account, harness and reason. Explain each placement and harness choice.
   Add the models that you did not place. Ask for one confirmation of the table.
5. Write the table to a temporary JSON file. State all four lists. `effort` is
   `null` when the model id has the effort in it.

   ```json
   {
     "deep": [{ "runtime": "claude", "model": "opus", "effort": "xhigh", "priority": 1, "harness": "lean" }],
     "normal": [{ "runtime": "claude", "model": "opus", "effort": "medium", "priority": 1, "harness": "lean" }],
     "fast": [],
     "frontend": []
   }
   ```

6. Preview: `rh seats tiers --file <json> --expected-revision <rev> --dry-run`.
   Check `added`, `removed` and each harness choice. A worker seat that the file does not state is
   removed. To keep a seat that no list uses, put it in `unrouted`.
7. Write: the same command without `--dry-run`. It also records the usable
   models, so `rh setup check --check-updates` can report a later change.
8. Check the result with `rh quota`. It prints one route line for each list.

## Refusals

- `revision_conflict`: read the lists again and repeat from step 3.
- `seat_tiers_invalid`: the message names the entry. Correct that entry.
- `seat_in_use`: a live terminal uses a seat that the file removes. Let it
  finish, or put the seat in `unrouted`.
- `seat_runtime_not_enabled`: the owner turned the runtime off. Remove its
  entries, or let the owner turn it on.
