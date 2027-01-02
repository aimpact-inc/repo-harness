# Setup Mode: Scaffold

Use when the user asks to create a new project, app, or module skeleton.
Run the shared preflight in `../SKILL.md` first.

## Protocol

1. Confirm the target parent path, project name, plan catalog entry, and package manager.
2. Use the plan catalog from `assets/plan-map.json`.
3. If the app needs agent runtime structure, select `ai_native_profile` as an overlay; otherwise keep the default `none`.
4. Run `rh run init-project <name> <plan> <bun|pnpm|npm>` in the parent folder. Plans B-F, L and M run the official create command of their stack: B Vite, C TanStack Start through `create-cloudflare` then `cf migrate`, D a Bun workspace with C in `apps/web` and E in `services/api`, E a Hono Worker through `cf init`, F `nsh init --template mixed` (or append `ts` after the package manager for TSX-only), L `nsh init --template rust`, M `nsgo init -module example.com/<name> <name>`. Plans A and G-K write the harness structure only and do not install the stack. The `scaffold` field of each plan in `assets/plan-map.json` (`stack` or `structure`) sets this for the CLI and the desktop app. Plan D needs bun. An unknown plan code exits 1. The scaffold writes no init-managed part.
5. Run `rh init --repo <target-repo>`. It writes `.ai/harness/policy.json` and the `.gitignore` managed block. It seeds the capability registry when selected. It leaves root instructions and `package.json` unchanged.
6. The scaffold does not discover context blocks. Register each existing directory that has its own `CLAUDE.md` or `AGENTS.md` in `.ai/context/capabilities.json` (under `registry`) or `.archcontext/model/nodes/` (under `archcontext`).
7. Verify scaffold output and workflow checks.

## AI-native Overlay

The AI-native profile is an overlay, not a new plan code. Keep the stack catalog for project
type, then use profile values such as `runtime-console`, `product-copilot`, or
`sidecar-kernel` to document agent UI protocol, Bun/Hono gateway, AG-UI event
transport, assistant-ui or CopilotKit surfaces, contracts, observability, and
MCP/HTTP sidecar boundaries.

## Failure Modes

- If no catalog plan fits, use Plan K and record the explicit stack choices.
- If the overlay would make product authority unclear, leave `ai_native_profile` as `none`.

## Boundaries

- Do not expose a separate AI scaffold command; this mode owns the overlay.
- First evaluate M for a personal multi-target product; use an optional Go local or Hono cloud backend. Mini programs and HarmonyOS require actual target validation.
- For NSH, choose F for flexible TSX UI over native capabilities or L for a narrow pure-Rust runtime. Read [the stack reference](https://github.com/aimpact-inc/repo-harness/blob/main/references/tech-stacks.md) for update boundaries and optional Cargo worktree tooling. Never install or replace Cargo globally from this scaffold.
