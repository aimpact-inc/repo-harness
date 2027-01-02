# Technology Stack Reference

This reference describes scaffold stack families, not product categories. Pick
the plan by frontend shell, backend/runtime boundary, deployment target, data
authority, and sidecar needs. Product domains such as finance, CRM, Web3,
healthcare, commerce, and internal operations are overlays on these stacks.

## Language Policy

- TypeScript is the main language. Web UI, native app UI (TSX), the Hono
  backend, contracts, and tooling use TypeScript.
- Rust is the second language. Use it for CPU hotspots, native kernels, and
  NSH native extensions or a pure-Rust NSH app when the runtime should remain narrow.
- Go is for container or long-running services, mainland-China clouds, and Plan M NSGo apps.
- Python is for research, data, and eval sidecars only.

## Quick Decision Tree

### Core Plans (A-F, L, M)

```text
Start -> What stack boundary changes the scaffold most?
|
|-- Docs, blog, or content site with little app state?
|   `-- Plan A: Astro-first SSR/content shell
|
|-- Rich client-only React app?
|   `-- Plan B: Vite 8 client-only app shell
|
|-- One React webapp needs public SEO/SSR plus a client-heavy workspace?
|   `-- Plan C: TanStack Start + Vite + Cloudflare Workers
|
|-- Shared frontend/backend contracts in one repo?
|   `-- Plan D: Bun workspace monorepo with Hono backend
|
|-- Cloudflare web/edge delivery is the primary deployment shape?
|   `-- Plan E: Workers SSR/static assets/R2/KV/Queues/DO plus external SQL
|
|-- Personal product needs desktop/mobile/web or mini-program exploration?
|   `-- Plan M: Go + NSGo (first recommendation, mini programs experimental)
|
|-- Native desktop or mobile app?
|   |-- Plan F: NSH + TSX for flexible UI and native capabilities
|   `-- Plan L: NSH pure Rust for a narrow performance-focused runtime
|
`-- Need a sidecar/runtime family?
    `-- Choose Custom Presets (G-K)
```

### Custom Presets (G-K)

Use these as sidecar/runtime families, not domain presets:

- Plan G: Python research/data/agent sidecar
- Plan H: Go container or long-running service
- Plan I: Local-first or lightweight SQL stack
- Plan J: Rust hotspot/native kernel
- Plan K: Fully custom stack-family composition

## Default Policy

- Web UI is the React ecosystem on Vite. Do not default to Next.js. If a React
  webapp needs public SEO/SSR plus an authenticated workspace, use TanStack
  Start + Vite on Cloudflare Workers.
- For personal products targeting multiple app platforms, first evaluate NSGo (Plan M). Mini programs and HarmonyOS are experimental, not a delivery guarantee.
- For other native desktop and mobile apps, prefer NSH (Plans F and L). Do not use WebView shells (Tauri, Electron, or similar) or Expo/React Native.
- Start new work on the latest stable major in `assets/versions.json`, for
  example Hono 5, TypeScript 7, Vite 8, and Astro 7. Do not scaffold on an
  older major. Check the registry before you change that file.
- The default backend is Hono 5 + TypeScript on Cloudflare Workers. Move a CPU
  hotspot to Rust compiled to Wasm with workers-rs. Use Go (Plan H) for
  container or long-running services and for mainland-China clouds.
- Prefer a shared monorepo over disconnected frontend/backend repos. Use Bun
  workspaces by default; add Turborepo only when repo scale needs orchestration.
- Use the Cloudflare CLI `cf` (1.0 GA since 2026-12-08) for Cloudflare
  projects: `cf init`, `cf dev`, `cf build`, `cf deploy`, and
  `cloudflare.config.ts`. Do not start new projects on Wrangler or
  `wrangler.jsonc`. Run `cf migrate` on an existing Wrangler project. `cf` still
  calls Wrangler internally for Rust Workers.
- Prefer Cloudflare for web and edge delivery: Workers for TanStack Start SSR
  webapps and Hono APIs, static assets on Workers, and R2, KV, Queues, Durable
  Objects, and Hyperdrive where they fit.
- Do not default to D1. Use Postgres/Supabase for durable authority and
  SQLite/Turso/libSQL for lightweight, local-first, edge, or embedded workloads.
- Keep agent runtimes on a VPS or container when they need stable Node APIs,
  local tools, long-lived processes, heavier sidecars, or predictable
  filesystem/process behavior. Put them behind the Hono backend.
- Treat MCP servers, model providers, and agent frameworks as tool/runtime
  layers. They do not own product authority.
- Treat object storage, queues, Redis, vector stores, ClickHouse,
  Temporal/Inngest/BullMQ/Trigger.dev, and OpenTelemetry as opt-in capability
  boundaries, not mandatory defaults.

## Plan A: Astro-first SSR/content shell

Use when the site is docs, blog, reference material, or public content pages
with small interactive islands.

Default stack:

- Astro 7 + TypeScript
- Astro content collections for docs/blog/reference material
- React islands only where interaction justifies the runtime
- Cloudflare Workers static assets or Worker SSR
- Postgres/Supabase or SQLite/Turso by workload

Do not use Plan A for a product webapp. A webapp that needs SEO landing pages
uses Plan C.

## Plan B: Vite 8 client-only app shell

Use when the core surface is a dense, interactive React app that does not need
crawler-visible SSR landing HTML.

Default stack:

- Vite 8 + React + TypeScript
- TanStack Router + TanStack Query
- shadcn/Radix-style components + Tailwind CSS
- Zustand/Jotai only for local UI state that is not server cache
- Postgres/Supabase for durable authority, or SQLite/Turso for lightweight cases

This is the default shell for runtime consoles, internal tools, admin surfaces,
dashboards, and agent-visible app state. If the same product needs public
landing SEO/SSR and authenticated workspace routes, use Plan C instead of
scaffolding separate `apps/marketing` and `apps/web` frontend deploys.

## Plan C: TanStack Start Workers webapp

Use when the React webapp itself needs public SEO/SSR and an authenticated or
browser-heavy app workspace in one frontend deployment.

Default stack:

- TanStack Start + Vite + React
- React + TanStack Query + typed route/server contracts
- Cloudflare Workers with `@cloudflare/vite-plugin` 2, Worker assets,
  `cloudflare.config.ts`, and `cf deploy`
- `/` as SSR/prerender-capable landing route with title/meta/OG/canonical
- `/app` as route-level client-only boundary with `ssr: false`; lazy-load
  browser-only/WebGL components inside the client route
- One deployable frontend component under `apps/web`
- Next.js is not the default recommendation

If Start + Workers fails a thin scaffold gate, evaluate React Router 8
framework mode as the explicit fallback. For a Cloudflare-only app that is built around
React Server Components, RedwoodSDK is an option. Do not make the fallback a
default `apps/marketing` + `apps/web` split. If SSR is only for docs/content,
use Plan A instead. If backend authority is substantial, use Plan D and keep
the Hono backend explicit.

## Plan D: Shared frontend/backend monorepo

Use when frontend, backend, contracts, workers, and sidecars should evolve
together.

Default stack:

- Bun workspaces
- Apps: one `apps/web` frontend by default; API, Agent, MCP, NSH native app, or
  admin surfaces only when they own separate runtime authority
- Services: Hono 5 backends on Workers, workers, and sidecars
- Packages: contracts, UI, data access, tool adapters, test fixtures
- Optional Turborepo only when build graph orchestration is worth the cost

This is the preferred shape for AI-native systems that need shared contracts
between UI, backend, tool adapters, approvals, artifacts, and sidecars.

## Plan E: Cloudflare edge web stack

Use when the web delivery shape is Cloudflare-first.

Default stack:

- Cloudflare Workers for TanStack Start/Vite SSR webapps and Hono 5 APIs
- Worker static assets for static/client-only assets or content shells
- Rust compiled to Wasm with workers-rs for CPU hotspots (Cloudflare marks
  Rust on Workers as beta)
- R2 for object storage
- KV for small edge lookup data
- Queues for async work
- Durable Objects for coordination/stateful edge primitives
- Hyperdrive where Cloudflare-to-Postgres connectivity matters
- Postgres/Supabase or SQLite/Turso for SQL authority

D1 is opt-in only. Do not choose it by default for cost-sensitive or agent-heavy
workloads. Agent runtimes that need Node compatibility, local tools, long-lived
workers, or heavier sidecars run on a VPS or container behind the Hono backend.

## Plan M: Go + NSGo personal multi-platform app

First evaluate this for personal products that need several app targets,
especially where a mini-program might be useful. Keep a single Go app and
choose a local/standalone Go service or a Hono cloud/serverless API only if a
backend is needed; do not scaffold both by default.

- Follow the [official NSGo project guide](https://github.com/nsgo-dev/nsgo).
  Scaffold uses `nsgo init -module example.com/<name> <name>`; replace the
  example module path with the intended publishing path before release.
- Pin the Go tool in go.mod and retain the actual Go-generated dependency
  files and nsgo.yaml. Use `go tool nsgo check`, `go tool nsgo test`,
  `nsgo doctor`, `nsgo build`, and the upstream setup-nsgo action when needed.
- Upstream reports desktop, mobile and web targets. HarmonyOS, WeChat, QQ,
  Alipay and Douyin mini programs remain experimental. Check actual platform
  APIs, package budgets and real devices. The upstream [mini-program architecture](https://github.com/nsgo-dev/nsgo/blob/main/docs/architecture/miniprogram.md) documents the 2 MiB per-package constraint, split WASM and still-unverified vendor-device sharing behavior.
  Neither a successful web build nor a local preview qualifies a mini-program
  for production publication.
- No automatic tool install or target deployment is part of this plan.
  NSH remains preferable for projects with established NSH controls or a
  specific Rust-native runtime need.

## Plan F: NSH + TSX native app

Use for a native app with rich or frequently changing interface and product logic; retain native capabilities and controls in Rust. This is the flexible default, not an assumption that every workload is faster.

Default stack:

- Official mixed template by default; when no app-native extension is needed, use `rh run init-project <name> F bun ts`.
- NSH 0.12 (Rust core + TSX UI) for macOS, Windows, Linux, iOS, and Android
- `nsh.json` manifest, `app/` TSX UI, `nsh dev`, `nsh check`, `nsh test`, and
  `nsh package --target <platform>`
- Rust extensions under `ext/` for native capabilities and kernels
- Shared Hono/API boundary or Supabase/Postgres backend
- Choose Plan M for a personal multi-target product or mini-program exploration

NSH is pre-1.0. Pin the version and plan one migration for each minor release.
Use compatible shared native crates such as [nsh-design](https://github.com/aimpact-inc/nsh-design), [fin-ui](https://github.com/aimpact-inc/fin-ui) and [gen-ui](https://github.com/aimpact-inc/gen-ui) as needed, rather than duplicating their controls. A signed static TSX OTA update requires the matching installed native shell and API/features; native changes require rebuilding that shell. Do not use WebView shells or Expo/React Native.

## Plan L: NSH pure Rust native app

Use for a narrow native application whose control logic, startup, latency or
memory constraints justify an all-Rust runtime. Choose based on a measured
target workload, not a blanket performance or binary-size promise.

- Official `nsh init <name> --template rust`, `nsh.json` with `rust: "."` and
  `root: "App"`, and a registered Rust component in `src/lib.rs`.
- Reuse compatible Rust control crates where relevant. Do not link TSX/QuickJS
  unless the product needs it.
- Pin NSH and the Rust toolchain. Use `nsh run`, `cargo test`, `nsh test`,
  and `nsh package --target <platform>` on the real target.
- Native code changes need a rebuilt executable; an explicit binary-delta
  updater can reduce downloads, but is not static TSX OTA.
- See [NSH 0.12 Rust app structure](https://github.com/longbridge/nsh/blob/v0.12.0/website/docs/rust.md).

### NSH tooling reference (F and L)

Load the [official NSH 0.12 Skill](https://github.com/longbridge/nsh/blob/v0.12.0/skills/nsh/SKILL.md) and its
[tooling index](https://github.com/longbridge/nsh/blob/v0.12.0/skills/nsh/references/tooling.md)
as needed. Follow upstream installation and setup-nsh instructions with a
reviewed version. Use `nsh add` / `nsh update` for dependencies; retain real
nsh.lock and Cargo.lock wherever the selected template generates them.
Do not install or replace tools automatically. These references govern the
three official template modes (`ts`, `mixed`, `rust`).

### Cargo parallel worktrees (Plans F and L, optional)

For Rust compilation in multiple Herdr worker worktrees, consider the pinned
[huacnlee/cargo v0.103.0-6 release](https://github.com/huacnlee/cargo/releases/tag/v0.103.0-6).
The release reports fixes for several multi-Cargo deadlocks and reuse of
unchanged compiled code. Same-checkout builds serialize; separate worktrees
can still build concurrently. Rare first-build, differing environment or
build-script inputs, concurrent source edits, and nested Cargo calls can
still hang. Stop a stuck build and retry after verifying its process and
worktree state; avoid simultaneous edits in one checkout.

This is an optional, owner-approved project toolchain choice, not a scaffold
dependency. Pin the reviewed release and verify the official artifact for the
actual host before use. Keep standard Cargo as the default, do not replace
global Cargo or install the fork automatically, and obtain approval before
changing the pin. Generate and commit the real Cargo.lock using the selected
Cargo instead of hand-writing it. Measure parallel throughput and resource
use; the upstream measurements are not project-specific evidence.

## Plan G: Python research/data/agent sidecar

Use for research pipelines, data work, eval jobs, model-framework code, and
Python-owned agent runtimes.

Default stack:

- `uv`
- FastAPI or Pydantic AI
- DuckDB + Polars
- Artifact storage and reproducible run outputs
- Hono backend owns app-facing auth, run IDs, tools, approvals, and telemetry

For pure product finance domains, prefer treating finance as a domain overlay
rather than assuming Plan G is required.

## Plan H: Go container or long-running service

Use when a service must run in a container or as a long-running process, or
must deploy to a mainland-China cloud.

Default stack:

- Go standard library `net/http`, or narrow Go workers
- Container deploy on a VPS or the target cloud
- Hono backend for product-facing contracts and auth when the product also runs
  on Workers
- Postgres/Supabase for durable authority
- Queues/streams only when the capability needs them

Go stays behind a clear HTTP/MCP boundary. It does not take over app authority.

## Plan I: Local-first or lightweight SQL stack

Use when the main constraint is local-first state, embedded data, edge-light SQL,
or sync ownership.

Default stack:

- SQLite or Turso/libSQL
- Turso Sync for new local-first sync work; explicit replication, conflict, and
  ownership contracts
- Loro/CRDT only when collaborative document state requires it
- Hono or existing app API boundary

Keep local-first document state separate from TanStack Query server cache and
from UI chrome state.

## Plan J: Rust hotspot/native kernel

Use when a CPU hotspot or native kernel needs Rust.

Default stack:

- Rust compiled to Wasm with workers-rs, called from the Hono Worker, for CPU
  hotspots on Workers
- Rust crates for parsers, indexing, sandboxing, native kernels, and
  low-latency tools
- NSH Rust extensions when the kernel serves a Plan F app
- MCP tools or narrow HTTP jobs behind Hono for standalone tools

Keep the Rust boundary narrow. TypeScript keeps product authority.

## Plan K: Fully custom composition

Use when the stack cannot be expressed as the other catalog families plus overlays. A good custom plan
still states:

- frontend shell
- backend/runtime boundary
- data authority
- deployment target
- sidecar languages and protocols
- observability and approval boundaries

## AI-Native Scaffold Profiles

AI-native scaffold selection is an overlay on the stack-family catalog, not
a new lettered plan.

| Profile | Use case | Default boundary |
|---------|----------|------------------|
| `none` | Normal app | Use the selected catalog family unchanged |
| `chat-agent` | AI chat, RAG, or help assistant | assistant-ui or AI SDK stream over the existing API |
| `collaborative-editor` | AI-aware documents, CMS, or knowledge workspace | Vite app + editor primitives + explicit sync contracts |
| `runtime-console` | Trace/replay/prompt playground/approval console | assistant-ui + AG-UI + Bun/Hono gateway |
| `product-copilot` | In-app copilot | CopilotKit or assistant-ui headless + AG-UI business actions |
| `workflow-agent` | Workflow/DAG builder | React Flow/xyflow + Monaco + AG-UI workflow events |
| `generative-ui-agent` | Agent-generated forms/cards/tables | Safe React registry; A2UI remains experimental |
| `browser-agent` | Browser automation/RPA workbench | AG-UI browser-run events with Playwright/Browserbase/Stagehand worker |
| `research-agent` | Evidence/report workspace | assistant-ui + artifacts + optional Python research pipeline |
| `coding-agent` | Repo/PR/DevOps agent | assistant-ui + Monaco/diff/terminal panels + optional MCP tools |
| `enterprise-agent-platform` | Multi-tenant agent platform | Astro docs shell + Vite app surfaces + Hono gateway |
| `voice-agent` | Realtime voice or call assistant | WebRTC/media boundary with AG-UI side-channel |
| `sidecar-kernel` | Python/Go/Rust kernels | Bun/Hono gateway with MCP or narrow HTTP sidecars |

Generated structure overlays currently exist for:

- `assets/project-structures/ai-native-runtime-console.txt`
- `assets/project-structures/ai-native-product-copilot.txt`
- `assets/project-structures/ai-native-collaborative-editor.txt`
- `assets/project-structures/ai-native-sidecar-kernel.txt`

## AI Runtime Defaults

- assistant-ui is the default React chat/agent UI runtime.
- AI SDK is useful for provider abstraction, simple tool streaming, and UI
  stream helpers. It is not the whole orchestration layer by itself.
- AG-UI is the event protocol for complex runtime UIs that need runs, tools,
  shared state, interrupts, approvals, replay, artifacts, or multimodal updates.
- Bun/Hono owns the app-facing agent gateway unless an existing backend already
  owns that boundary.
- OpenAI Agents SDK, Mastra, LangGraph, Pydantic AI, or a custom runner should
  be selected only when the product needs multi-step state, handoffs, memory,
  evals, approvals, or durable execution.
- MCP tools and sidecars stay behind contracts. They should not become product
  authority.
