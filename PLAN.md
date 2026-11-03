# Plugboard — plan (codename: mcp-father)

> One local hub for all your MCP servers. Connect each server once; every agent
> gets one endpoint with Pi-style code mode. A minimal CLI and a native Mac app.

Status: v2, 2026-10-30. Decisions confirmed.

- **M0 done:** see [spikes/m0/REPORT.md](spikes/m0/REPORT.md).
- **M1 done** (pi-mcp fork in `packages/mcp`): see its `CHANGELOG.md`.
  - 81 tests pass, including fixes from an independent review.
  - Live: Linear negotiates 2026-07-28; AWS, DeepWiki and Chrome DevTools fall back to 2025.
  - Legacy SSE wasn't needed: none of your servers use it.
- **M2 done** (core and CLI):
  - Config read and written with comments kept.
  - Upstream pool: lazy connections, an era cache, idle stop, backoff.
  - Catalog with full-text search.
  - Commands: `plug add/rm/ls/auth/secret/refresh/tools/call/doctor`.
- **M3 done** (code mode):
  - The `execute` runner on pi-codemode: in-script search and describe, a run-time budget that pauses while tools run, output budgets with `input_ref`, observed result shapes, and an executions log.
  - `plug mcp`: stdio, both protocol eras, four tools.
  - `plug run` and `plug log`.
- **Pulled forward from M5:** policy enforcement (`readOnly`, rules, `auto` defaults), `plug policy`, and a y/N prompt in the terminal.
- **Safety review** (`policy/review.ts`): sorts tools by their labels and flags what labels miss: inputs that take raw code, SQL, commands, or an HTTP method and path; names that suggest secrets; labels that disagree with the leading or trailing verb of the name. Suggestions only tighten (ask first) and skip tools with a rule of their own. Shown after `plug add`, by `plug review [--apply]`, at `/api/review`, on each tool in `/api/tools`, and on each server's page in the app.
- **Connecting:** `plug connect` detects a desktop app (Claude Desktop) running since before its config changed and offers `--restart`; the app shows "Restart to load" with a button. `plug connect --url` and the Agents page give the HTTP URL with a bearer header, and `/mcp/<token>` for URL-only clients (traced as `/mcp/{token}`).
- **Agents manage Plugboard** (`manage/builtin.ts`): eight tools (thirteen with insights, runs, and proposals) in the catalog as server `plugboard` (a reserved name), so the four downstream tools stay the same. Reads and tightening run; adding, removing, and loosening ask every time through approvals, without "always allow" (`kind: "manage"`, `permanent: false`). Decisions read the config file fresh, so "off, then on again" counts as loosening. Changes run the same `plug … --json` commands the app uses. Secret values are refused before anyone is asked. A `review` MCP prompt walks an agent through a second opinion, and its `reason` reaches the approval panel as its claim.
- **Approvals (M5, most of it):**
  - The daemon's broker (`policy/approvals.ts`) holds an `ask` call until the user answers in the Mac app (a floating panel that never takes focus, plus a notification) or with `plug approvals` / `approve` / `deny`. The first answer wins, 2 minutes without one denies, and "Always allow" writes an exact rule.
  - The app long-polls `/api/approvals`. When nobody is watching, the daemon opens the app in the background.
  - On a read-only server, tools not labeled read-only now ask instead of failing: labels are hints, so the user decides with the arguments in front of them.
  - Asking inside the agent's own window (done): for 2026 clients that declare elicitation, `execute` and `call` run in a paused run (`server/agent-runs.ts`) and return `input_required` with the questions and a random token as `requestState`, bound to the client and arguments; the retry brings the answers and the same run goes on. The approval also waits in the app and CLI, and the first answer counts. `plug mcp` sends its 2025 clients' calls as 2026 and asks them with `elicitation/create` itself, since the daemon serves 2025 HTTP statelessly. `approvals.channel` `"app"` or `"cli"` turns it off.
- **Upstream questions (MCP elicitation, done):** a server's form or link question during a call goes to the calling agent's window when its client can show it (2026 MRTR on that call; for a 2025 server's `elicitation/create`, the only call in flight), and to the broker either way (`PendingQuestion` in `/api/approvals`, answered with `POST /api/questions/<id>`, `plug answer`, or the app's panel). Form answers keep only the fields asked for.
- **Live lists, progress, tasks, resources, prompts (done):** connections listen for `list_changed` (`subscriptions/listen` on 2026 servers, pushed notices on 2025 ones) and reload that server's tools; `execute` sends `notifications/progress` after each call; the fork declares the Tasks extension (`io.modelcontextprotocol/tasks`) and follows a `resultType: "task"` call through `tasks/get` and `tasks/update` (cancelling with `tasks/cancel`); scripts get `listResources()` and `readResource()`; servers' prompts are offered as `<server>__<prompt>` (`server/upstream-prompts.ts`).
- **M4 mostly done** (daemon):
  - `plug daemon run|install|uninstall|start|stop|restart|status|logs`, using a LaunchAgent.
  - HTTP `/mcp` serves both eras through the SDK handler, with a bearer token and loopback Host/Origin checks.
  - The control API: `/api/status|refresh|log|auth`, plus the OAuth callback on the daemon's port.
    - The endpoints are one route table (`server/router.ts`).
    - Errors are JSON `{ "error": "<sentence>", "code": "<reason>" }`. The reasons are `bad_request`, `invalid_json`, `unauthorized`, `not_found`, `method_not_allowed`, and `internal`.
    - An unknown path is a 404. A wrong method is a 405 with an `Allow` header. Malformed JSON is a 400. A failure nobody expected is a JSON 500, never an HTML page.
  - Background catalog refresh, and the config reloads when the file changes.
  - `plug mcp` relays to the daemon when it runs, so client configs hold no token.
  - `plug connect` for Claude Code, Codex, Cursor, Pi and Claude Desktop, with backups and `--undo`.
  - Not done: `plug import`. Your clients only list Executor, so there is nothing to import yet.
- **Tracing done** (OpenTelemetry, pulled forward for debugging):
  - Every process (daemon, `plug mcp`, CLI commands) records standard OTel spans and log events in `traces.db` (SQLite, OTLP data model, 7 days).
  - Spans are written when they start and when they end, so hangs show as open spans and crashes as spans whose process is gone.
  - W3C trace context flows from the agent (`_meta.traceparent`) through the bridge and daemon (HTTP `traceparent`) to upstream servers (`_meta.traceparent`, SEP-414).
  - Attribute names follow the OTel MCP and GenAI conventions. Argument and result previews are masked and capped (`trace.payloads`: none, preview, full).
  - `plug trace ls|show|events|stats|inflight|timeline|sql|clear`. Optional OTLP export to Jaeger or Grafana (`trace.otlpEndpoint`).
- **Mac app, first cut** (`app/`, M6 started):
  - SwiftUI, Swift 6, macOS 15+, no dependencies. A Swift package plus `build.sh`, no Xcode project.
  - Servers (icons from MCP serverInfo or the website, status, Sign In / Set Secret, Add, Import), Activity (runs → steps → arguments and results, from `/api/traces`), Agents (connect buttons). A native menu bar menu with server icons. Settings: Show in Dock (off means menu bar only), Show in menu bar, Open at login.
  - The app icon is `app/AppIcon.icon`, an Icon Composer file: a 3×3 patch panel with two cables, as SVG layers. Xcode's `actool` compiles it into Assets.car (Liquid Glass on macOS 26+) and AppIcon.icns (earlier versions). The menu bar shows the same panel with one cable, and an empty panel while the daemon is down (`Mark.swift`).
  - `swift build` records the minimum macOS (15.0) as the SDK version, and macOS draws such an app in its old style: a title bar strip that doesn't line up with the sidebar. `build.sh` records the real SDK with `vtool`, so the app gets the current look (glass toolbar, floating sidebar). Every page uses the system's hard scroll edge effect on macOS 26+ (`blurUnderToolbar`, AppKit's NSScrollPocket), as System Settings does: flat at the top, and once the page scrolls, the toolbar's blurred bar with a faint edge. AppKit only hides that bar at the top for its own scroll views, so `blurUnderToolbar` shows it from the SwiftUI scroll position (`onScrollGeometryChange`, `toolbarBackgroundVisibility`).
  - Sign-in pages served by the daemon: a start page (destination host, scopes in words, Continue / Cancel), a finishing page, and a result page that links back with `plugboard://`.
  - Server pages: On and Read-only switches, note, Add Another Account (same URL, new name, its own sign-in), Remove, and every tool with an on/off switch and its own approval level. Discover: popular and searched entries from the official MCP Registry, with logos and an official seal, added with only the inputs they require.
  - App structure: one `Route` for every place (links, the menu bar, menu commands, restoring the last page); File and View menu commands with shortcuts; sheets opened from the window, so commands reach them. Errors are `Problem`s: a bottom banner with Try Again and a timer that pauses on hover, and in-place failures for tools, traces, agents, and Discover; no modal alerts. A version mismatch with the daemon is named as such. `os.Logger` (subsystem dev.plugboard.app) logs actions, navigation, and daemon errors. Swift Testing covers routes and error wording.
  - The sidebar is laid out like System Settings' (`Sidebar` in `MainWindow.swift`): a search field that narrows pages by name and keywords; the pages (Servers, Activity, Agents, Discover) and a second group of settings pages (General, Approvals, Agent Access), each with a white symbol on a colored rounded tile (`SidebarIcon`); and at its foot, plainly, the daemon: "Plugboard <version>" and "Port <port>" on their own lines. The settings pages are laid out as Servers and Activity are (`RowsPage`, `RowsSection`, `SettingRow`, and `ChoiceRow` with a checkmark for one of several choices), and the ⌘, window shows the same sections (`GeneralSettings`, `ApprovalSettings`, `AgentAccessSettings`); `plugboard://settings[/approvals|/agent-access]` opens them in the main window. Snapshots draw the sidebar in a window of its own (`Sidebar.png`), since its glass can't be captured.
  - Servers opens as a full-width list with nothing selected: icon, name, note, then the problem or the tool count. Clicking a server opens its page in the list's place, across the window: it fades in over the list in 0.15 s, and Esc fades it out to reveal the list. Nothing slides. Back and Forward in the toolbar (⌘[ and ⌘], also in the View menu) retrace every page and server page visited (`Store.go(to:)`, `Place`), as in System Settings. There is no split; the actions are in each row's context menu. The last server isn't reopened at launch.
  - Motion is short and local (`Motion`): pages fade, never slide; sections open in about 0.2 s. Activity, Servers, and Agents are plain stacks in a scroll view on one flat background (`RowsPage`), not Lists: on macOS 26 a List takes the desktop's tint and pins its section titles under the toolbar in a lighter band. Opening a run moves only the rows under it; a run's steps load while the pointer rests on it; a new run shows at the top only when you are at the top. Discover keeps every list it has read in memory and shows it at once, reading it again in the background after 10 minutes or when servers change; the popular list is read at launch. `plug discover` keeps the popular list a day and each search an hour on disk (`registry/`), and shows the last copy, with its age, while the registry can't be reached.
  - Load and odd input, tried with `PLUGBOARD_FIXTURES=stress PLUGBOARD_BENCH=1 PLUGBOARD_SNAPSHOT=<dir>` (`Fixtures.swift`): 400 servers with odd names (emoji, right-to-left, Zalgo, zero-width, slashes), 5,000 tools, a 2 MB script, 20,000 calls, a 30,000-span trace with repeated ids, loops of parents, a 3,000-deep chain, and absurd numbers, an approval with megabytes of arguments. Each page opens in 30-100 ms with it. How: lazy lists (sections are real Sections); a server's tools 50 at a time, since a form makes every row with its AppKit switch and menu (5,000 took 19 s to open and never finished closing); a trace built once per run, 50 rows a level, repeats folded, freed without recursion; long text cut, with Show All and Copy All; tool chips laid out in one pass; a tool-to-server map instead of scans. Polls set only what changed (an equal value still redraws its readers) and a busy daemon is called stopped only after three misses; lists decode item by item, so one bad record is left out instead of breaking the screen; icons are scaled to 256 px off the main thread; 40 traces stay loaded. Numbers too big for an Int read as "?" instead of crashing, names stay one part of an API path, and a Discover search can start with "-".
  - Code reads as in Xcode (`Highlight.swift`, Xcode's colors, light and dark): scripts as JavaScript, arguments and results as JSON, run summaries too. A small tokenizer, not a parser, so half a JSON document or a cut script still colors; results are cached, and past 100 KB text stays plain. A direct call (`server__tool({...})`) shows its arguments indented; a tool result shows the text inside its MCP content with real line breaks (indented when it is JSON) instead of one string full of `\n`. Every code block has a copy button on hover.
  - Virtualized: lists are lazy stacks (only rows in view are made); code is a native text view (`CodeView`, TextKit 1 with non-contiguous layout: it lays out only the lines on screen, so megabytes scroll smoothly, with selection across lines and Find); colors are worked out off the main thread past 8,000 characters. TextKit 2 was tried first and leaked each closed view's layout (about 17 MB a visit for a 1 MB script), found with the bench's repeat visits (`PLUGBOARD_BENCH_FOCUS`, `_VISITS`, `_HOLD` for heap). A run's steps are the tree flattened into the lines on screen (`TraceTree.lines`), in a lazy box past 15 lines, so 30,000 steps are all reachable. A server's tools stay 50 at a time: a form isn't lazy.
  - Server icons: a logo with its own background fills its tile to the edges; one without sits on a soft tile that follows light and dark mode, and a plain black or white mark flips shade so it never vanishes (`IconLook`, `LogoTile`). There are no white tiles. Picked from two rounds of prototypes (table, cards, inbox, split; then rich list, tabs, inspector, rail). The page keeps labels short and puts explanations in tooltips; Activity, Agents, Discover, Settings, and the sheets follow the same rule, and the summary tiles are gone.
  - Look and motion: server pages are grouped forms like System Settings, and rows show one status line instead of badges. Motion is shared in `Motion`: springs without bounce (about 0.3 s), none on keyboard or search, and none at all with Reduce Motion. Counts roll, rows move between groups, the refresh icon turns while it works. The sign-in pages are one plain column in neutral colors with no gradients: the destination, the access asked for, and one button. The first page fades in once and the success check draws itself; they follow Reduce Motion and Increase Contrast.
  - Approvals: a floating panel with the arguments and the script, a notification, and a raised-hand menu bar icon while a call waits.
  - Not yet: a bundled `plug`, SMAppService for the daemon, live updates over SSE (it polls every 5 s; approvals already long-poll).
- **Improving tools (agents propose, the user approves):** Plugboard does no AI work. It counts, keeps, and enforces; the user's own agent studies the counts and proposes fixes.
  - Repeat guard (`codemode/repeat-guard.ts`): after 3 failures of the same tool with the same arguments in 10 minutes, identical calls are held for 2 minutes and fail at once with the last error. Other arguments still go through. Not for Plugboard's own tools or recipes.
  - Results too large for the model: a direct `call` result over the output budget, like a script's output, becomes an overview (`codemode/overview.ts`): the shape, each list's length, a sample cut down until it fits, and a one-line script that reads it, written with the result's own field names. The full value is kept 30 minutes (50 at most, 64 MB) under a `result_ref`, read with `input_ref` or `loadRef(ref)` in any script.
  - Run log: each call records its error, result size, and an arguments fingerprint; each run how much the model saw and whether it was cut. `state.db` also counts searches (with hit counts) and the fields scripts read (`improve/usage.ts`).
  - Field tracking (`codemode/instrument.ts`): the script runs inside an inner async function, and `tools` is wrapped so results are proxies that record each field path read (`issues[].title`). Returning, stringifying, or passing a value on reads all of it. Stacks drop the wrapper's frames, so lines and columns read as before.
  - `plug insights` / `plugboard__insights` / `/api/insights` (`improve/insights.ts`): failing tools with their most common errors, the same call failing again and again, slow tools, large results with the fields scripts read, scripts that keep calling the same tools, searches that found nothing, proposals waiting, and how approved changes worked out.
  - Proposals (`improve/store.ts`, `improvements.json` next to the config): notes on a tool, recipes (named scripts with typed params), and views (the fields a direct call returns). Agents propose with `plugboard__propose_note|recipe|view` (run at once: they change nothing) or `plug improve propose`; `plugboard__recent_runs` shows them the code and errors behind a finding. Only the user approves: `plug improve [show|approve|reject|rm]` or `/api/improvements`. Recipe code must parse as an async function body and call tools that exist; the user sees which tools it calls. Proposing a recipe under an approved one's name is a new version (`replaces`), and `remove: true` proposes removing it; either takes effect only on approval.
  - Once approved: notes show after the tool's description in search and describe, and after the error when a call fails. Recipes are server `recipes` in the catalog (a reserved name), found by search and run with `call`, `recipes.<name>(args)`, or `tools.recipes__<name>(args)`; they run inside the calling script, so every call in them passes the same policy and approvals. A view trims direct calls only; scripts still get the full result.
  - Before and after: each approved change against the week before it (failure rate for notes, characters the model got for views, runs and calls for recipes), with "too few runs yet" under 3 on either side.
  - The `improve` MCP prompt (`/mcp__plugboard__improve` in Claude Code) walks an agent through insights, runs, and evidence-backed proposals.
  - Not yet: approving in the Mac app (the API is there), and replaying recorded read-only calls to test a change before approving it.
- **Scripts that read like an SDK:**
  - `tools.<server>.<tool>(args)` beside the flat id (`codemode/instrument.ts`: the `tools` wrapper resolves server namespaces; a misspelled tool gets "did you mean" by edit distance within its server). Declarations in search and describe are grouped the same way (`codemode/declarations.ts`, regrouping pi-codemode's rendering).
  - Arguments are checked before a call is sent (`codemode/args-check.ts`): missing required arguments (with the misspelled one that was passed), wrong types, values outside an enum, and unknown names when the schema forbids extras or the name is plainly a typo. Only the top level, only what the schema states.
  - Result types for tools without an `outputSchema` are learned (`shape.ts`: a JSON Schema per tool, merged across calls, so fields seen only sometimes become optional) and rendered as the declaration's return type.
  - Tool errors name the tool; a script that fails reading a result gets the shapes of the results it got.
- **Hubs:** `upstream/hub.ts` recognizes gateways (Executor's `integrations`/`search`/`invoke`) and code-mode tools (a required `code`-like string on an `execute`-like tool).
  - `unwrap: true` (`plug edit <server> --unwrap`) lists a gateway's tools as the server's own: `<integration>__<tool>`, or `<integration>_<account>__<tool>` for several accounts, each with the inner id stored in the catalog (`via`) and called through `invoke`. Executor's `requiresApproval` maps to destructive. Accounts that fail are skipped with a warning. Live: 237 tools over 11 accounts in 1.6 s.
  - Code-mode tools are tagged in search, and describe tells agents to send scripts to them with `call` rather than nest scripts, with the server's own instructions (now kept in the catalog for every server and shown once per server in describe).
- **Moving agents' MCP servers in** (`cli/import.ts`, `cli/client-moves.ts`, `cli/executor-import.ts`): `plug import … --move` adds servers and then turns them off in each client they came from: `enabled = false` in Codex's TOML (only that line changes), `"disabled": true` in Windsurf, and removal (jsonc-parser edits) in Claude Code (user and project scope), Cursor, Claude Desktop, Pi, and VS Code. Servers bundled with an agent (commands inside an app bundle or `~/.codex`) are kept. Each file is backed up, and `moved.json` records every change; `plug import --restore [name…]` puts the backup back byte for byte when the file hasn't changed since, and otherwise re-applies each entry in place. Executor's MCP sources are read from its `data.db` (read-only): one server per integration and account, OAuth as `auth: "oauth"`, API keys as `${secret:<name>-<variable>}` references, non-MCP integrations skipped with a reason; Executor is turned off only once all its sources are in.
- **Control and sources (CLI):**
  - `plug enable|disable`, `plug edit` (note, read-only), `plug tools off|on` (off tools are invisible to agents, not just blocked), `plug policy default`.
  - `plug import` reads Claude Code, Cursor, Claude Desktop, Pi, Windsurf, VS Code, and Codex configs (read-only) and moves their keys to the vault.
  - `plug discover [query]` and `plug discover add <registry name>`: the official MCP Registry (`registry.modelcontextprotocol.io/v0.1`). "Official" means the publisher's domain is the service's own, not a proxy or a shared host.
- **Your config:** 11 servers in `~/.config/plugboard/config.jsonc`.
  - Linear, AWS and Chrome DevTools work today.
  - The others need `plug auth <name>`.
  - Laminar needs `plug secret set laminar-dev` and `laminar-prod`.

### Decisions (confirmed 2026-10-30)

| Topic | Decision |
|---|---|
| Name | **Plugboard**, CLI `plug`. |
| Audience | Personal tool first, open source later. So: MIT license and a clean repo from day one, no telemetry sent anywhere (traces stay in a local file unless you set an OTLP endpoint). Notarization, DMG, and Homebrew wait until the public release. |
| Sources | MCP servers only. |
| Import | Only from MCP clients (Claude Code, Cursor, Codex, Pi, Claude Desktop, VS Code, Windsurf, OpenCode). No Executor import. |
| MCP client | Fork Pi's `@earendil-works/pi-mcp` into `packages/mcp` and update it to the 2026-07-28 spec, keeping 2025-11-25 working ([§7a](#7a-the-pi-mcp-fork)). |
| Sandbox | Pi's `@earendil-works/pi-codemode` from npm, unmodified. Fork it only if we hit a wall. |

---

## 1. TL;DR

- **What:** a local daemon that connects to all your MCP servers (stdio and remote
  HTTP with OAuth) and gives Claude Code, Cursor, Codex, Pi, and Claude Desktop
  **one** MCP endpoint.
- **Code mode:**
  - The endpoint exposes four tools (`search`, `describe`, `execute`, `call`), not
    hundreds.
  - The agent writes JavaScript that calls many tools in a sandbox, and only the
    final output returns to the model.
  - The sandbox is Pi's `@earendil-works/pi-codemode` (QuickJS compiled to WASM).
  - Inside scripts we use the same globals as Pi's own codemode tool
    (`tools.*`, `searchTools`, `describeTool`, `text`, `store`).
- **Stack:**
  - Daemon: TypeScript on Bun, compiled to one binary named `plug`.
  - Upstream MCP (to your servers): our fork of Pi's `pi-mcp`, updated to the
    stateless 2026-07-28 spec while keeping 2025-11-25 working.
  - Downstream MCP (to agents): the official `@modelcontextprotocol/server` v2.4,
    which speaks both protocol versions. Pi has no server side to fork.
  - Mac app: SwiftUI menu bar app plus one window. It drives the daemon over a
    local API.
- **Minimal on purpose:**
  - MCP servers only.
  - Local only.
  - One config file as the source of truth.
  - About 15 CLI commands.
- **Why not just use or fork Executor:**
  - It is about 430k lines of TypeScript on Effect, built for multi-tenant cloud
    use.
  - Its desktop app is an Electron window around the web UI, with no menu bar.
  - It has no importer or config writer for existing clients.
  - New OAuth tokens go to a plaintext file by default.
  - The model can approve its own tool calls by default.
- **Effort:** about 5 weeks for one developer with coding agents to reach personal
  v1 (M0–M6, including the pi-mcp fork). The open-source release adds 2–3 days
  ([Milestones](#15-milestones)).

---

## 2. Research summary

Sources read: Executor source (`RhysSullivan/executor`), pi-mono (`packages/codemode`,
`packages/mcp`, `packages/coding-agent`), `nicobailon/pi-mcp-adapter`,
`yolonir/pi-codemcp`, `steipete/mcporter`, `cloudflare/agents` (codemode), the MCP
2026-07-28 spec changelog, and Cloudflare's and Anthropic's code-mode posts.

### Your current setup (Executor 1.6.8, port 4789, `mode=passthrough`)

- **11 connections, all MCP:** AWS, Chrome DevTools, ClickHouse (token expired),
  Datadog, Intercom, Laminar dev and prod, Linear, PostHog, Supabase (read-only),
  and Vercel (note: "Prod, do it very safely").
- **Requirements this gives us:**
  - Several accounts for one service.
  - A note per connection that the model sees.
  - Visible health and auth expiry.
  - Read-only production connections.
- **Passthrough mode** exposes `search` and `invoke` only. Your agents are not using
  code mode today.

### Executor (closest product)

- **Architecture:**
  - One Bun daemon on loopback serves the web UI, `/api`, and `/mcp`.
  - `executor mcp` is a thin stdio↔HTTP bridge, so stdio client configs hold no
    secret.
  - It runs as a LaunchAgent (`sh.executor.daemon`).
  - Auth is one bearer token (`~/.executor/server-control/auth.json`).
- **Two surfaces:**
  - codemode: `execute` plus a `skills` docs tool.
  - passthrough: `integrations`, `search` (schemas only for hits), and `invoke`
    (marked destructive, so the client's own approval applies).
- **Sandbox:**
  - In-process QuickJS with a lazy `tools` proxy over one host function.
  - TypeScript shapes come on demand through `describe`.
  - The timeout clock pauses while a tool call runs.
  - Limits: 64 MB memory, 30k-character results.
  - "Shape memory" learns output types for tools with no schema.
- **Approvals:** a script pauses as a suspended fiber waiting on a deferred value,
  and a later `resume` completes it.
  - The default channel is `model`, which means the model approves itself.
  - Other channels are a browser link and native elicitation.
  - Paused executions live in memory and are lost on restart.
- **Search:** a hand-written weighted keyword scorer that runs over all tools on
  every query. No full-text index.
- **Policies:** glob rules over tool addresses, most restrictive wins. The default is
  approve, except tools annotated `destructiveHint`, which need approval.
- **Secrets:** a plaintext JSON file is the default store for OAuth tokens. Keychain
  (`@napi-rs/keyring`) and 1Password are opt-in.
- **Heavy parts:**
  - Tenant, owner, and subject on every row.
  - Five sandbox runtimes.
  - A plugin system the author is now removing.
  - Artifacts.
  - OpenAPI, GraphQL, and Google sources.
  - Electron plus Bun (two runtimes).
  - Telemetry.

### Pi (the code mode you asked for)

- **`@earendil-works/pi-codemode` 1.4 (MIT, depends only on `quickjs-wasi`):**
  - Each run gets a fresh worker thread and QuickJS instance (~20 ms).
  - The only capability is calling the tools you inject.
  - Values cross the boundary as JSON.
  - Built-ins are frozen before the script runs.
  - A script waiting on nothing fails at once instead of hanging.
  - `renderDeclarations()` turns JSON Schema into TypeScript declarations for the
    model.
  - A Bun-compiled binary works if you pass `wasm` and `workerUrl`.
- **Pi's coding agent** wires MCP tools into codemode as hidden ("deferred") tools.
  Scripts find them with `searchTools()` (BM25), `describeTool()`, and
  `describeNamespace()`, so MCP schemas never enter the tool list.
  - Output is capped at 10k tokens, keeping the head and tail; the full text spills
    to a file.
  - Tool descriptions stay fixed while servers connect, to keep the prompt cache.
- **`@earendil-works/pi-mcp`** (about 3,300 lines, MIT): a clean client with full
  OAuth (discovery, PKCE, dynamic registration, CIMD, refresh, step-up). Its gaps:
  - It targets protocol 2025-11-25 only (`LATEST_PROTOCOL_VERSION`).
  - No elicitation.
  - No legacy SSE transport.
  - No server side.

  Upstream, issue [#10416](https://github.com/earendil-works/pi/issues/10416)
  (2026-07-28 support) is open and was reopened by maintainers. Issue
  [#10274](https://github.com/earendil-works/pi/issues/10274) (elicitation) was
  closed as not planned. So we fork it ([§7a](#7a-the-pi-mcp-fork)).
- **pi-mcp-adapter (community):** ideas worth copying:
  - Failure backoff ("failed 12s ago: reason").
  - A bearer-command resolver (`op read …`, 5-minute cache).
  - Observed output shapes.
  - Lazy servers with idle shutdown.
  - Auth links and approvals shown to the user, never the model.
- **pi-codemcp (community):** ideas worth copying:
  - `result_ref` for oversized results.
  - Saved "chains" (a tested script promoted to a reusable tool).
  - Profiles.
  - Type-checking before running.

### Other prior art

- **Cloudflare Code Mode:** the newest runtime puts `search`, `describe`, and `run`
  inside the sandbox, the same direction as Pi. Cloudflare reports about 1,000
  tokens for a 2,500-endpoint API. Its MCP result precedence: `isError` → throw,
  then `structuredContent`, then JSON-parse the text, then raw text.
- **Anthropic "Code execution with MCP":** reports 150k → 2k tokens with progressive
  disclosure. Intermediate data stays in the sandbox.
- **Claude Code has tool search on by default.** For Claude Code, our value is
  cross-server composition, results staying out of context, and one place for
  config and auth, more than tool-list size. For Cursor, Codex, and Pi, tool-list
  size still matters.
- **mcporter:**
  - Gives us the client config import matrix (§12).
  - Reuses one connection for servers with the same launch command, args, env, and
    credentials.
  - Never replays a call that may have run.
  - Probes for the 2026 or 2025 protocol on each server.
  - Has a working notarized Bun binary release flow.
  - Its credentials are plaintext or password-encrypted JSON, with no Keychain.

### MCP spec 2026-07-28 (current; it changes the design)

- **Stateless:**
  - No `initialize`, no `Mcp-Session-Id`, no GET stream.
  - Each request carries the protocol version and client capabilities in `_meta`.
  - Servers must implement `server/discover`.
  - HTTP requests need `Mcp-Method` and `Mcp-Name` headers.
  - List results carry `ttlMs` and `cacheScope`.
- **Server requests are gone:** elicitation, sampling, and roots now use multi
  round-trip requests (MRTR). The server returns `input_required`, and the client
  retries with the answers plus an opaque `requestState`. Roots, sampling, and
  logging are deprecated.
- **OAuth 2.1:**
  - Client ID Metadata Documents (CIMD) are preferred.
  - Dynamic client registration (DCR) is deprecated.
  - `resource` (RFC 8707) and PKCE are required, and tokens are keyed by issuer.
- **Token passthrough is forbidden:** our local auth must stay separate from
  upstream tokens.
- **Annotations are hints only.** Use them for defaults, never as a security control.
- **Aggregators should prefix tool names and keep tool order deterministic.**
- **Most clients and servers still speak 2025-11-25,** so we support both eras on
  both sides: the pi-mcp fork upstream, SDK v2.4 downstream.

---

## 3. Goals and non-goals

**Goals (v1)**

1. Add an MCP server once (URL, command, or pasted JSON) and use it from every agent.
2. Handle auth once: OAuth sign-in, API keys, and env vars, with secrets in the macOS Keychain.
3. Code mode that matches Pi's: agents batch, chain, and filter tool calls in one round trip.
4. Keep agent context small no matter how many servers are connected.
5. Per-tool policy: allow, ask, or deny. Approval prompts go to the human, never to the model.
6. Import existing setups from MCP clients (Claude Code, Cursor, Codex, Pi, Claude
   Desktop, and others) and point their configs at Plugboard.
7. A native Mac app for status, sign-in, policy, activity, and approvals.
8. A CLI that does everything the app does, so it works headless and agents can drive it.

**Non-goals (v1)**

- OpenAPI, GraphQL, or Google Discovery sources.
- Cloud hosting, teams, remote access.
- Windows or Linux apps. The daemon will probably run on Linux, but we won't test it there.
- A server marketplace. We may add search over the official MCP Registry later; it is still in preview.
- Artifacts or generated UI.

---

## 4. Name

`mcp-father` works as a codename. Candidates, checked 2026-10-30:

| Name | CLI | npm | Notes |
|---|---|---|---|
| **Plugboard** (recommended) | `plug` | free | A switchboard operator's board: many lines, one panel. Short CLI, no Homebrew conflict. |
| Switchyard | `yard` | taken (0.1.0 squatter) | A rail yard that routes trains. Longer. |
| Mothership | `ms` | taken (0.3.0) | Fits the "father" theme, but generic. |
| Capo | `capo` | taken; also an existing Mac music app | Dropped. |

Check the GitHub org, the domain, and trademarks before committing. This doc uses
**Plugboard** / `plug` from here on.

---

## 5. Architecture

```
 Claude Code ─┐  HTTP  127.0.0.1:<port>/mcp  (bearer token)
 Cursor ──────┤
 Codex ───────┤        ┌──────────────────── plug daemon (Bun binary, LaunchAgent) ────────────────────┐
 Pi ──────────┤ stdio  │                                                                               │
 Claude Desk ─┘ (plug  │  Downstream MCP server (SDK v2, both eras) ── search / describe / execute / call│
                 mcp)  │        │                                                                      │
                       │        ▼                                                                      │
                       │  Code mode runner ── pi-codemode sandbox (QuickJS WASM in a worker thread)    │
                       │        │  tools.<server>__<tool>(args)                                        │
                       │        ▼                                                                      │
                       │  Policy gate ── allow / ask / deny ──► approvals: client elicitation, app, CLI │
                       │        │                                                                      │
                       │        ▼                                                                      │
                       │  Upstream manager ── pi-mcp fork (stdio, HTTP, both eras, OAuth, elicitation) │
                       │        │           catalog cache + FTS5 search (SQLite)                       │
                       │        ▼                                                                      │
                       │  linear  datadog  vercel  chrome-devtools  laminar-dev  laminar-prod  …       │
                       │                                                                               │
                       │  Control API /api/* + SSE /events ◄── plug CLI, Plugboard.app                 │
                       └───────────────────────────────────────────────────────────────────────────────┘
```

### Processes

| Process | What | Lifetime |
|---|---|---|
| `plug daemon` | Everything above, in one process. Owns the state database (exclusive lock). | LaunchAgent with `KeepAlive`, installed by the app (SMAppService) or `plug daemon install`. |
| `plug mcp` | Thin stdio↔HTTP bridge for stdio-only clients. Reads the token itself, so client configs hold no secret. Starts the daemon if needed. | One per client session. |
| `plug <cmd>` | CLI over the control API. | Short-lived. |
| `Plugboard.app` | SwiftUI menu bar app and window. Uses only the control API and SSE. | Optional. |
| Upstream stdio servers | Children of the daemon. | Started on first use, stopped after an idle timeout (default 10 min). |

### Ports and local auth

- The port is picked at random from 30000–49151 on first run and saved in the config (`ensurePort` in `config/file.ts`). The range stays below macOS's ephemeral ports, so an outgoing connection never holds it.
- One listener on `127.0.0.1:<port>`, serving:
  - `/mcp`: streamable HTTP.
  - `/api/*`: the control API.
  - `/events`: SSE.
  - `/oauth/callback`: the OAuth redirect.
- Every request except `/oauth/callback` and `/api/health` needs
  `Authorization: Bearer <token>`.
- The token is 32 random bytes in `~/Library/Application Support/Plugboard/token`
  (mode 0600), compared in constant time.
- Reject non-loopback `Origin` or `Host` headers (blocks DNS rebinding).
- This token never goes upstream. Upstream servers only see their own credentials.

### Files

| Path | Content | Source of truth? |
|---|---|---|
| `~/.config/plugboard/config.jsonc` | Servers, policies, settings. Human-editable, dotfile-friendly, hot-reloaded, mode 0600. | Yes |
| Keychain, service `dev.plugboard` | One item, `vault-key`: the 256-bit key for the vault. | Yes |
| `~/Library/Application Support/Plugboard/vault.enc` | API keys, OAuth state and tokens, OAuth client secrets. AES-256-GCM, mode 0600. | Yes |
| `~/Library/Application Support/Plugboard/state.db` | SQLite: catalog cache, FTS index, tool hashes, executions log, observed shapes. | No (cache and log) |
| `~/Library/Application Support/Plugboard/env.json` | Login-shell environment snapshot for stdio servers. | Regenerated |
| `~/Library/Logs/Plugboard/` | Daemon log and a stderr ring buffer per stdio server. | No |

### Config format

A superset of the common `mcpServers` shape, so JSON pasted from any server README
works. `mcpServers` is accepted as an alias for `servers`.

```jsonc
{
  "servers": {
    "linear":  { "url": "https://mcp.linear.app/mcp", "auth": "oauth" },
    "datadog": { "url": "https://mcp.datadoghq.com/…", "headers": { "DD-API-KEY": "${secret:datadog-api-key}" } },
    "laminar-dev":  { "url": "…", "headers": { "Authorization": "Bearer ${secret:laminar-dev}" } },
    "laminar-prod": { "url": "…", "headers": { "Authorization": "Bearer ${secret:laminar-prod}" },
                      "note": "Production. Read-only unless the user asks.", "readOnly": true },
    "vercel": { "url": "https://mcp.vercel.com", "auth": "oauth", "note": "Prod, do it very safely", "readOnly": true },
    "chrome-devtools": { "command": "npx", "args": ["-y", "chrome-devtools-mcp@latest"], "idleTimeout": "10m" }
  },
  "policy": {
    "default": "auto",                                   // from annotations, see §9
    "rules": { "*__delete_*": "ask", "supabase__execute_sql": "deny" }
  },
  "codemode": { "timeoutMs": 60000, "maxCalls": 100, "maxOutputTokens": 10000 },
  "approvals": { "channel": "auto", "timeoutMs": 120000 }
}
```

- Several accounts for one service are just several servers (`laminar-dev`,
  `laminar-prod`). This avoids Executor's integration/connection/owner model.
- `note` appears next to the server name for the model. Use it for warnings like
  "prod".
- `readOnly: true` denies every tool not annotated `readOnlyHint: true`.
- Secret references:
  - `${secret:NAME}`: from the Keychain.
  - `${env:NAME}`: from the environment.
  - `${cmd:op read op://vault/item/field}`: runs the command and caches its output
    for 5 minutes, with a 10 s timeout.

---

## 6. Downstream surface (what agents see)

Four tools with **fixed** descriptions, in a fixed order, so client prompt caches
stay warm. The server list (names, notes, tool counts, health) goes in the server's
`instructions`; the SDK sends it in whichever form each protocol era uses. A model
that needs it fresh can call `search` with no query.

| Tool | Input | Does |
|---|---|---|
| `search` | `{ query?, server?, limit? = 8 }` | BM25 (SQLite FTS5) over tool name, description, parameter names, and server note. Returns one line per tool plus full TypeScript declarations for the top 3. With no query, lists servers and their tools. Reads only the cache, so it never starts a server. |
| `describe` | `{ tools: string[] }` | Full TypeScript declarations (`renderDeclarations`), server instructions, and the observed output shape when a tool has no `outputSchema`. |
| `execute` | `{ code }`: raw JS. The optional first line `// @options: {"timeout_ms":…, "max_output_tokens":…, "input_ref":…}` is Pi's format. | Runs the script in the pi-codemode sandbox. Returns a status line, the output, and the calls made (name, ok/error, ms). |
| `call` | `{ tool, args }` | One direct call, for one-offs and for clients that handle code poorly. |

### Inside the sandbox (same as Pi's codemode, so prompts and habits transfer)

- `await tools.<server>__<tool>(args)` calls any enabled upstream tool.
  - Names are flat, so pi-codemode is used unmodified. `__` follows the spec's
    advice to prefix aggregated tool names.
  - The proxy gives "did you mean…" errors for wrong names.
- `await searchTools(query, { limit?, server? })`, `await describeTool(name)`, and
  `await describeServer(name)` let a script find tools without another round trip.
- `text()`, `console.log()`, `image()`, `return`, and `exit()` produce output.
- `store()` / `load()` keep JSON across runs, per calling client.
- `input` holds an earlier oversized result when the script is started with
  `"input_ref"`.
- There is no network, file system, timers, or modules. Calling tools is the only
  capability.

### Tool results inside scripts

The order follows Cloudflare's codemode:

1. `isError: true` rejects with an `Error` carrying the tool's text.
2. If there is `structuredContent`, resolve to it, typed by `outputSchema` when the
   tool declares one.
3. If the result is a single text block that parses as JSON, resolve to the parsed
   value (typed `unknown`, with the observed shape in `describe`). Many servers
   return JSON as text, so this saves a `JSON.parse` in almost every script.
4. Otherwise resolve to the text as a string.

### Output to the model

- The default budget is 10,000 tokens (chars/4). Over budget, keep the head and the
  tail around a `…N tokens truncated…` marker, and keep the full value under a
  `result_ref` for 10 minutes.
- Our own deadline pauses while a tool call or an approval is pending (Executor
  does this). pi-codemode runs with `timeoutMs: Infinity`, and we abort it through
  its signal.
- Each execution is logged: client, code, calls, timings, and an output preview.

### Why this shape

- Discovery inside the sandbox is where Pi and Cloudflare both ended up. It costs
  almost no fixed context and scales to thousands of tools.
- Top-level `search` and `describe` let an external agent read types before writing
  code, which prevents argument errors.
- A single call costs about the same through `call` as through a script
  (pi-mcp-adapter measured this), and some clients handle `call` better.
- Fixed descriptions matter because many clients cache tool lists and ignore
  `list_changed`.

---

## 7. Upstream connections

- **Library:** `@plugboard/mcp`, our fork of pi-mcp (§7a). It supports both
  protocol eras and stdio and streamable HTTP. Legacy SSE is added only if one of
  your servers needs it.
- **Lifecycle:**
  - Connect on first use. Reuse one connection per identical launch (command, args,
    env, credentials), as mcporter does.
  - Stop stdio servers after `idleTimeout`. Stop their whole process group.
  - On HTTP 404 (session expired), reconnect once. On network errors, back off from
    1 s to 30 s.
  - **Never retry a call that may have run** (a timeout after sending), because it
    may have had side effects.
  - After a failure, back off for 60 s and tell the agent "linear failed 12s ago:
    <reason>" instead of retrying on every call.
- **Catalog cache:**
  - Store tool lists in SQLite with a hash per tool.
  - Refresh on `list_changed` and on `plug refresh`. Otherwise refresh when the
    upstream `ttlMs` (2026 era) runs out, or every 24 h.
  - If a refresh fails, keep the last good catalog and mark it stale.
  - `search` and `describe` read only the cache.
- **Stdio environment (important on macOS):**
  - A LaunchAgent does not inherit your shell's PATH, so `npx`, `uvx`, mise, and nix
    binaries are missing.
  - At install time and with `plug doctor --fix-env`, snapshot `$SHELL -lic env` to
    `env.json`.
  - Spawn each server with PATH and HOME from the snapshot, its own `env`, and its
    resolved secrets. Nothing else from the daemon's environment.
- **Health:** each server is `ok`, `sleeping`, `needs-auth`, `stale`,
  `error <reason>`, or `disabled`. Health changes go out over SSE to the app and to
  `plug status`.
- **Upstream elicitation:** when an upstream server asks the user for input (for
  example, a form to confirm a paid action), the fork hands the request to the same
  approvals broker as our own `ask` policy (§9). It goes to the human, never to
  the model.

## 7a. The pi-mcp fork

Fork `@earendil-works/pi-mcp` 1.4.0 (pi-mono commit `318d9ad`, 2026-10-30) into
`packages/mcp`, published inside the repo as `@plugboard/mcp`. Keep the MIT license
and its `LICENSES/` folder, and add a `NOTICE` naming the origin commit. Keep its
design: transport-neutral client core, no official SDK dependency.

**Changes:**

1. **Dual-era negotiation:**
   - Probe `server/discover` first, with a short timeout (about 3 s).
   - On an error, an unknown method, a malformed reply, or a timeout, fall back
     right away to `initialize` (2025-11-25).
   - Remember the result per server and re-probe when the URL or command changes.
   - Tolerate late replies from a probe that timed out.
   - Follow the published versioning guidance for falling back: check the HTTP 400
     body, and re-spawn stdio servers when needed.
2. **2026-07-28 mode:**
   - Send `_meta` (protocol version, client capabilities, client info) on every
     request.
   - Send the `Mcp-Method` and `Mcp-Name` HTTP headers.
   - No session ID and no GET stream. Use `subscriptions/listen` for
     `list_changed`.
   - Read `ttlMs` and `cacheScope` from list results.
   - When a broken stream forces a retry, send the request again with a new ID.
3. **MRTR:** when a result has `resultType: "input_required"`:
   - Pass `inputRequests` to a host callback.
   - Retry with `inputResponses` and the unchanged `requestState`.
   - Cap the rounds per call (16).
4. **Elicitation in both eras:**
   - Form and URL modes.
   - Handle 2025-era `elicitation/create`, and 2026-era elicitation through MRTR.
   - The host callback decides how to ask the user. URL mode opens the browser
     from the app. Never send a URL to the model.
5. **Extension hooks:** extra client capabilities, extra request `_meta`, and
   handlers for custom methods and notifications. Issue #11353 asked Pi for these.
6. **Legacy SSE transport:** only if M0 shows one of your servers still needs it.
7. **Tests:**
   - Keep pi-mcp's suite.
   - Add fixture servers for 2026-only, 2025-only, both versions, and broken
     probe replies.
   - Add MRTR rounds and elicitation in each era.

**Done when:**

- Every one of your servers connects under the right era.
- The 2025 suite still passes.
- A 2026 fixture server's `input_required` form reaches `plug approvals` and the
  call finishes.

**Upstreaming:** issue #10416 is open, so once the fork is stable, offer the
dual-era work back to Pi as a PR. Your call when.

---

## 8. Auth and secrets

- **OAuth** (`"auth": "oauth"`, or detected from a 401 with `WWW-Authenticate`):
  - `plug auth <server>` or the app's **Sign in** button starts the flow, and the
    daemon opens the browser.
  - The flow is spec-compliant: discover the protected resource and authorization
    server, use PKCE S256, send `resource`, and check `iss`.
  - The callback is `http://127.0.0.1:<port>/oauth/callback`. The port is random
    per install but fixed once picked, because some providers reject changing
    redirect URIs. If the port does change, the next sign-in registers the client
    again when the stored registration names another redirect URI.
  - **Client identity, in order:**
    1. A per-server `clientId` / `clientSecret` override.
    2. A Client ID Metadata Document hosted at an HTTPS URL we control (GitHub Pages
       is enough; Pi uses `pi.dev/oauth/client.json`).
    3. Dynamic client registration, as a fallback for servers not on the 2026 spec.

    While the tool is personal, dynamic registration plus manual overrides cover
    most servers. If a server needs a metadata document before then, host the
    document on GitHub Pages; this doesn't require making the repo public.

    M0 probe of your servers: 7 support dynamic registration, and 3 of those
    (Vercel, Linear, PostHog) also support metadata documents. **Slack and Render
    support neither**, so each needs a pre-registered `clientId` from an app you
    create in that provider's console.
  - Tokens are stored in the Keychain per server and issuer. One refresh runs at a
    time per server.
  - Changing a server's URL deletes its tokens (mcporter does this).
- **When a token expires mid-script:**
  - The call fails with `needs-auth: run "plug auth clickhouse" or click Sign in`.
  - The app sends a notification.
  - The model never receives a sign-in link to follow.
- **Static secrets:**
  - `plug secret set NAME` reads from stdin and writes to the Keychain.
  - Secrets are resolved only when a request is sent or a server starts. They never
    enter the sandbox, the logs, or the model.
- **Secrets storage, v1 (changed after M0): Keychain key plus an encrypted vault.**
  - The login keychain holds one 256-bit key (`dev.plugboard` / `vault-key`),
    written through `/usr/bin/security`.
  - All secrets (API keys, OAuth state) live in
    `~/Library/Application Support/Plugboard/vault.enc`: AES-256-GCM, mode 0600,
    atomic writes.
  - Why: `security -i`, the only way to pass a value without putting it in argv,
    truncates lines at 4096 characters. That caps values at about 2 KB, and OAuth
    state is often bigger.
  - Item ACLs name `security`, which is Apple-signed and stable, so updating our
    binary does not trigger prompts.
  - The catch: any process running as you can read the key through `security`.
    That is equivalent to a 0600 file and fine for a personal tool.
- **Keychain access, v2:** move secrets behind the signed app (a team access group
  and a small XPC or socket service). Then only Plugboard can read them.

---

## 9. Policies and approvals

- **Levels:** `allow`, `ask`, `deny`. For each call the most specific rule wins:
  1. Exact tool (`vercel__delete_project`).
  2. Glob (`*__delete_*`, `vercel__*`).
  3. The server's `readOnly`.
  4. `default`.
- **`auto` default:**
  - `readOnlyHint: true` → allow.
  - `destructiveHint: true` → ask.
  - Anything else → allow, or deny on `readOnly` servers.
  - Annotations are hints, so explicit rules always win.
- **Approval flow:** when a script calls an `ask` tool, its `await` stays pending and
  the VM stays suspended in memory. With `approvals.channel: "auto"`, the request
  goes to one of these, in order:
  1. **The calling client.**
     - 2026 clients: `execute` returns `input_required` with an approval form, and
       `requestState` names the suspended execution. The client's retry delivers the
       answer and the same script continues (MRTR).
     - 2025 clients: `elicitation/create`. Claude Code has supported form
       elicitation since v2.1.76; Cursor, VS Code, and Codex document it.
  2. **The Mac app**, when the client can't ask. A notification with Approve, Deny,
     and Always allow shows the tool, a summary of the arguments, the client, and the
     script.
  3. **The CLI:** `plug approvals`, then `plug approve <id>` or `plug deny <id>`.
     The app and the CLI can both answer; the first answer wins.
- **Timeout:** after 120 s with no answer, deny with a clear error. Suspended runs
  are in memory only; a daemon restart cancels them.
- **"Always allow"** writes a rule to `config.jsonc`, so it is visible and reversible.
- **The model never gets a tool that approves.** Executor's default lets the model
  approve itself, and we don't copy that.
- **Approval forms never ask for secrets.** The spec forbids form-mode elicitation
  for secrets.

---

## 10. CLI

One binary, `plug`. Every command has `--json`.

```
plug                                    status: daemon, servers, health, connected clients
plug add <name> <url> [--header K=V] [--note …] [--read-only]
plug add <name> -- <command> [args…] [--env K=V]
plug add <name> --json '<mcpServers entry>'   paste from a README
plug rm <name>
plug auth <name>                        OAuth sign-in (opens browser)
plug secret set|rm|ls <name>
plug tools [server] [-q query]          browse/search the catalog
plug call <server__tool> '{json}'       one direct call
plug run [file.js | -]                  run a code-mode script (same sandbox as execute)
plug import [--from claude-code,cursor,codex,pi,claude-desktop,vscode,windsurf,opencode] [--dry-run]
plug connect <client> | --all | --undo <client>
plug approvals | approve <id> | deny <id>
plug log [-f]                           recent executions and calls
plug daemon install|uninstall|start|stop|status|logs
plug mcp                                stdio MCP bridge for stdio-only clients
plug doctor [--fix-env]                 PATH snapshot, Keychain, port, each server
```

`plug run` and `plug call` let Pi and other shell-first agents use Plugboard with no
MCP at all. This fits Pi's preference for CLIs over MCP. A one-page `SKILL.md` will
teach agents these commands.

---

## 11. Mac app

SwiftUI, Swift 6, macOS 15+, no third-party dependencies in v1. It is a thin UI over
the control API; all MCP logic stays in the daemon. The Swift MCP SDK is pre-1.0 and
targets the 2025 spec only.

- **Menu bar** (`MenuBarExtra`, window style):
  - An overall status dot.
  - Servers with health: green ok, grey sleeping, orange needs-auth or stale, red
    error.
  - Pending approvals.
  - The last 5 executions.
  - **Open Plugboard…**
- **Main window**, with five sidebar sections:
  1. **Servers:**
     - Add by pasting a URL, a command, or a JSON snippet. Fields for headers and
       env; secrets go to the Keychain.
     - **Sign in**, an enable toggle, a note, and a `readOnly` toggle.
     - The tail of the server's stderr.
     - A "tools changed" banner (§13).
  2. **Tools:** search every tool, set allow / ask / deny, and see annotation badges.
  3. **Activity:** each execution's code, every call (arguments, timing, status), and
     the output. Updates live over SSE.
  4. **Clients:** detects Claude Code, Cursor, Codex, Pi, and Claude Desktop, shows
     which point at Plugboard, and has **Connect** and **Import** buttons.
  5. **Settings:** port, launch at login, code-mode limits, approval channel, reset
     token, open the config file.
- **Approvals:** `UNUserNotificationCenter` notifications with actions. If
  notifications are off, a small floating panel.
- **Daemon:**
  - The app bundles `plug` in `Contents/MacOS/` and registers
    `Contents/Library/LaunchAgents/dev.plugboard.daemon.plist` with
    `SMAppService.agent(plistName:)`. If the status is `.requiresApproval`, the app
    opens the Login Items pane.
  - **Install CLI** creates a symlink to the bundled binary, so the CLI and app share
    one signature.
  - A daemon installed earlier with `plug daemon install` (a plist in
    `~/Library/LaunchAgents`) is detected, and the app offers to replace it.
- **API client:** hand-written `Codable` models for about 15 endpoints, plus one SSE
  stream.
- **Distribution:**
  - **Personal phase:** `make install` builds the app with your Apple Development
    certificate (or "Sign to Run Locally"), copies it to `/Applications`, and links
    `plug`.
  - **Public release:** a Developer ID signed, notarized DMG, and a Homebrew cask
    that also links `plug`. Sparkle updates later.

---

## 12. Import and client setup

`plug import` reads each client's MCP config. It collapses duplicates by URL or
command, moves literal secrets to the Keychain, shows a diff, and writes
`config.jsonc`. Paths are from mcporter's import list, plus the project `.mcp.json`
and Pi, which mcporter misses:

| Client | Files |
|---|---|
| Claude Code | `~/.claude.json` (user and per-project `mcpServers`), `./.mcp.json`, `./.claude/settings*.json`, `~/.claude/settings*.json` |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Cursor | `~/.cursor/mcp.json`, `./.cursor/mcp.json` |
| Codex | `~/.codex/config.toml`, `./.codex/config.toml` (`[mcp_servers.*]`) |
| Pi | `~/.pi/agent/mcp.json`, `./.pi/mcp.json` |
| VS Code | `~/Library/Application Support/Code/User/mcp.json`, `./.vscode/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| OpenCode | `~/.config/opencode/opencode.json[c]`, `./opencode.json[c]` |

Imported OAuth servers need one `plug auth` each, because tokens are tied to each
client's OAuth registration.

`plug connect <client>`:

1. Back up the client's config to `~/.config/plugboard/backups/`.
2. Remove the servers Plugboard now manages.
3. Add one `plugboard` entry: HTTP with a bearer header where the client supports
   it, otherwise stdio `plug mcp`.

`plug connect --undo <client>` restores the backup.

Executor is not imported. You re-add your servers once with `plug add` or the app,
then turn Executor off.

---

## 13. Security model

- **The sandbox:**
  - It can only call enabled tools: no network, files, timers, or modules.
  - Memory is capped at 128 MB, and time and the number of calls are bounded.
  - At most 4 worker threads run at once.
  - Credentials stay in the daemon.
- **Main risk: cross-server data flow.** One script can read private data from
  server A and send it out through server B, for example when a tool result carries
  a prompt injection. Mitigations:
  - `readOnly` and prod notes.
  - `ask` on destructive tools.
  - The full audit log.
  - Per-client profiles later.
- **Tool "rug pulls":**
  - Every tool's description and schema is hashed.
  - When an upstream tool changes, the app and `plug status` flag it.
  - An optional `pinTools: true` per server sets changed tools to `ask` until you
    review them.
- **Local endpoint:** a bearer token, loopback-only `Origin`/`Host`, and no token
  passthrough.
- **Stdio servers** get only the environment snapshot and their own env.
- **Consent for imported servers:**
  - Imported or pasted stdio servers show the exact command and wait for consent
    before the first launch (the spec asks for this).
  - The config file can run commands, so keep it at mode 0600 and warn when other
    users can write to it.

---

## 14. Repo layout and stack

```
plugboard/                Bun workspace, MIT
  packages/mcp/           @plugboard/mcp: fork of pi-mcp, updated to 2026-07-28 (§7a)
  daemon/                 TypeScript, Bun. One package, compiled to one binary.
    src/
      cli/                command parsing (no framework)
      config/             load, validate (valibot), watch, atomic write
      upstream/           @plugboard/mcp clients, pool, lifecycle, env snapshot, backoff
      catalog/            SQLite cache, FTS5, declarations, observed shapes, hashes
      codemode/           pi-codemode sandbox, discovery globals, budgets, result refs, deadlines
      policy/             rule resolution, approvals broker (MRTR, elicitation, app, CLI)
      secrets/            keychain via security(1), env, cmd resolver
      server/             downstream MCP, control API, SSE, OAuth callback
      clients/            import/connect for each client format
    test/
  macos/                  Xcode project: Plugboard.app (SwiftUI)
  docs/                   SKILL.md for agents, benchmark.md
  PLAN.md
```

| Concern | Choice | Why |
|---|---|---|
| Runtime | Bun 1.3, `bun build --compile` | One binary, built-in SQLite with FTS5. Executor, mcporter, and pi-codemode all support Bun-compiled builds. |
| Sandbox | `@earendil-works/pi-codemode` 1.4 | You asked for Pi's code mode. Small, MIT, fresh VM per run, Bun support. |
| Upstream MCP | `@plugboard/mcp` (pi-mcp fork) | Small (about 3.3k lines), no SDK dependency, solid OAuth. We add the 2026 spec, MRTR, and elicitation. |
| Downstream MCP | `@modelcontextprotocol/server` 2.4 | Both eras, elicitation, and MRTR already done. Pi has no server to fork. Only `server/` imports it. |
| Storage | `bun:sqlite` | Cache, FTS5, logs. |
| App | SwiftUI, Xcode 27 | Native, small. `MenuBarExtra`, `SMAppService`, notifications. |

Build:

- `bun build --compile` for `bun-darwin-arm64` and `bun-darwin-x64`, joined with
  `lipo`, with `quickjs.wasm` and the worker entry embedded.
- Signing needs the JIT entitlements Bun binaries require (`allow-jit`,
  `allow-unsigned-executable-memory`).
- **Personal phase:** ad-hoc or Apple Development signing is enough.
  Notarization waits for the public release.

---

## 15. Milestones

Rough sizes for one developer with coding agents. Each milestone ends with a demo on
your real servers.

| # | Milestone | Scope | Done when |
|---|---|---|---|
| M0 | Spikes (1–2 d) | Repo setup (Bun workspace, MIT, git). pi-codemode inside a `bun --compile` binary. Stock pi-mcp against your Linear (OAuth), Datadog (header), and Chrome DevTools (stdio). Probe all 11 of your servers for `server/discover` and SSE-only behaviour. Run under launchd with the env snapshot. Check SMAppService with a locally signed app. | A compiled binary under launchd connects to all three, and one sandboxed script calls two of them. We know which of your servers speak 2026-07-28 and whether any needs SSE. |
| M1 | pi-mcp fork (4–5 d) | §7a: dual-era negotiation, 2026 mode, MRTR, elicitation in both eras, hooks, tests. | The §7a "done when" checks pass. |
| M2 | Core and CLI (3–4 d) | Config load/watch, upstream pool, catalog cache and FTS, `plug add/rm/tools/call/doctor`, foreground `plug daemon`. | `plug tools -q issue` finds Linear tools while Linear is asleep. `plug call` works for all 11 of your servers. |
| M3 | Code mode (3 d) | `execute`, in-sandbox discovery, result order, budgets, result refs, deadlines, executions log, `plug run`, `plug log`, stdio `plug mcp` with the four tools. | In Claude Code, one `execute` call joins Linear issues with Datadog monitors. Fixed context is under 2k tokens. |
| M4 | Daemon, HTTP, auth, import (4 d) | LaunchAgent, HTTP with token and Origin checks, OAuth (dynamic registration and overrides) with the Keychain, `plug secret`, `plug import`, `plug connect`. | Your Claude Code, Codex, and Pi configs are imported. All three work through one HTTP endpoint, and Executor is off. |
| M5 | Policies and approvals (2–3 d) | Rule resolution, `auto` defaults, `readOnly`, approvals broker (MRTR, elicitation, CLI), upstream elicitation, "always allow", tool-change flags. | A destructive Vercel call from a script waits for approval in Claude Code's dialog, then the same script finishes. |
| M6 | Mac app (5–7 d) | Menu bar, five sections, SSE, Sign in, approval notifications, SMAppService, Install CLI, `make install`. | Day-to-day use needs no terminal. **This is personal v1.** |
| M6b | Customization (4–6 d) | §15a: profiles per agent; defaults and rules (default arguments, argument rules, masking, rate limits, your own wording); call hooks (sandboxed `before`/`after`); toolkits, your own MCP prompts, event commands. | Claude Desktop connects to a read-only profile and Claude Code to everything; a hook masks emails in Supabase results inside an `execute` script; a pinned `team` stops agents looking it up. |
| M7 | Open-source release (later, 2–3 d) | Developer ID signing, notarization, DMG, Homebrew cask, a hosted Client ID Metadata Document, README, SKILL.md, the token benchmark, offering the fork's changes back to Pi. | `brew install --cask plugboard` works on a clean Mac. |

**Later:**

- OpenAPI sources.
- Sparkle updates.
- Keychain v2 behind the app.
- Remote access over Tailscale.

(Done since: profiles move to M6b; saved scripts are recipes; arguments are checked before each
call; `plug discover` browses and installs from the MCP Registry.)

---

## 15a. Customization (M6b)

Plugboard is customized in its config, at the least powerful level that does the job: data, then
rules, then sandboxed scripts, then shell commands. Agents may propose any of it; anything that
loosens needs the user. Every effect shows in traces. Agent lifecycle hooks (sessions, prompts, file
edits, shell commands) stay in the agent's harness, which can read `plug … --json`. No plugins with
network or file access in the daemon.

1. **Profiles per agent** (done: `config/types.ts` `Profile`, `policy.ts` `profileHides`/`decide`, the runner's `Scope`, `profileFromRequest`; tests in `profiles.test.ts`). `profiles.<name>` in the config: which servers (`servers`, default all),
   tools hidden by id pattern (`hideTools`, Plugboard's own and recipes included), `readOnly` (tools
   not labeled read-only ask), `policy` rules (they only tighten: the stricter of the global and the
   profile's decision wins), `maxOutputTokens`, and a `note` added to the instructions. A connection
   picks one: `x-plugboard-profile` header or `?profile=` on HTTP, `plug mcp --profile <name>` on
   stdio, written by `plug connect <client> --profile <name>`. No profile: everything, as today. An
   unknown profile serves nothing and says so.
2. **Defaults and rules** (done: `policy/tool-settings.ts`, `tools` and `profiles.<name>.tools` in the
   config, `plug set|unset|settings`; tests in `settings.test.ts`). Per tool id pattern: `defaults`
   (filled in when a call leaves them out, shown as defaults and no longer required), `params` (new
   arguments agents see, checked as given, read by before hooks and rules, and dropped before the
   call; the server's own argument of the same name wins), `rules`
   (`{ "if": { "<arg>": <value> | { in, notIn, not, matches, contains, missing } }, "then": level }`,
   first match; they only tighten), `mask` (a key anywhere, `a.path`, or `/regex/`, applied as the
   result arrives, so scripts, the model, and traces never see it), `limit` (`20/h`, per tool, in the
   daemon), and `description`. A profile's settings apply on top. Name overrides were left out: ids
   are what policies, notes, and recipes refer to.
   - **Agents configure it all** through Plugboard's own tools: `set_tool_settings` and `set_profile`
     besides the earlier ones (`manage/changes.ts` says what a change loosens: new defaults,
     dropped rules or masks, raised limits, other descriptions, a profile seeing or doing more).
     Tightening runs at once; loosening asks the user, with the agent's reason. Secret values in
     defaults are refused.
   - **The lock** (`agentChanges`: `open`, `ask`, `locked`) is set only in the app (Settings →
     Agents, through `POST /api/lock`); loosening it asks for Touch ID or the Mac's password. No CLI
     command changes it, so an agent can't unlock it with a command. `ask` makes every change ask;
     `locked` refuses and hides every tool that changes anything (proposals too), and drops the
     invitations from the instructions; reads still work. It governs agents acting through
     Plugboard: an agent with an unrestricted shell can still edit files as the user, which the
     agent's own sandbox or permissions must stop.
3. **Call hooks** (done: `policy/hooks.ts`, `before`/`after` in tool settings). JavaScript in a fresh
   QuickJS sandbox per call (no network, files, or tools; 2 s, 64 MB). `before` has `args`: return
   new arguments, nothing to keep them, or `block("why")`. `after` has `result` and `args`: return a
   new result, or nothing. Order: defaults, before hooks, the argument check and rules (so a hook
   can't slip past a rule), the call, after hooks, masking (so a hook can't undo a mask). They act
   inside `execute` scripts too, which harness hooks can't see into, each in a `plugboard.hook` span.
   Any change to a hook by an agent asks the user, removal included, since hooks are code.
4. **Toolkits, prompts, event commands** (done: `toolkits`, `prompts`, `events` in the config,
   `server/events.ts`; tests in `extras.test.ts`).
   - Toolkits name groups of tool patterns across servers. A profile's `toolkits` limits it to their
     tools (resolved into `onlyTools` when the config loads); a toolkit name works as `server` in
     search, and the overview lists them. Agents set them with `set_toolkit`; widening one that a
     profile uses asks.
   - The user's prompts are MCP prompts beside Plugboard's review and improve, with `{{argument}}`
     placeholders, offered in every mode (standalone too). Agents set them with `set_prompt`; any new
     or changed text asks, since agents follow it when the user runs it.
   - Event commands: `approval.waiting`, `server.down`, `server.up` (once per change of health),
     `proposal.new`. `/bin/sh -c` with the event as JSON on stdin and in `PLUG_EVENT_JSON`, plus
     `PLUG_EVENT`, `PLUG_SERVER`, `PLUG_TOOL`, `PLUG_CLIENT`, `PLUG_MESSAGE`; 15 s at most, output to
     the daemon log. Only the user sets them (`plug event`, the config): agents have no tool for
     them, since they run shell commands.

---

## 16. Testing and acceptance

- **Unit tests:**
  - Config parsing and secret references.
  - Policy resolution tables.
  - Declaration snapshots.
  - FTS ranking on a fixture catalog.
  - Result order and budgets.
  - Deadline pausing.
- **Integration tests:** fixture MCP servers built with SDK v2, covering:
  - stdio and HTTP.
  - Both protocol eras.
  - OAuth against a local mock authorization server.
  - Lazy start, idle stop, `list_changed`, 404 reconnect, backoff.
  - "Never retry a call that may have run".
  - Approval flows over MRTR, elicitation, and the CLI.
- **End to end:**
  - A scripted client runs `search → describe → execute` through `plug mcp` and
    through HTTP.
  - MCP Inspector for manual checks.
- **Benchmark:**
  - Five real tasks across your servers, each run two ways: direct MCP in the client,
    and Plugboard code mode.
  - Run in Claude Code (tool search on) and in Codex or Cursor.
  - Record fixed context tokens, total tokens, round trips, and wall time in
    `docs/benchmark.md`.
- **App:** XCTest for the API client and view models. A manual checklist for
  notifications and launch at login.

---

## 17. Risks and open questions

**Risks**

| Risk | Mitigation |
|---|---|
| stdio servers fail under launchd (PATH, mise/nix/nvm shims). | Env snapshot, `plug doctor`, a stderr tail per server. |
| OAuth differences between providers (no registration, fixed redirect URIs, expiring refresh tokens). | Fixed callback, CIMD, then DCR, then a manual `clientId`. A clear `needs-auth` state. Test on your servers in M0. |
| The 2025→2026 protocol transition (stateless, MRTR) is new, and client support varies. | Dual-era on both sides: the fork upstream, SDK v2 downstream. Fixture tests for both eras and broken probes. Approvals fall back to the app or CLI when a client can't ask. |
| Maintaining a fork of pi-mcp while Pi keeps changing it. | Record the origin commit. Keep our changes in separate modules where possible (negotiation, MRTR, elicitation). Offer them upstream (#10416) to shrink the diff. |
| Two MCP libraries (fork upstream, official SDK downstream). | A hard boundary: only `upstream/` imports the fork, and only `server/` imports the SDK. They share no types. |
| Bun binary signing (JIT entitlements), and notarization later. | Local signing in M0. Notarization in M7, using mcporter's release flow as a reference. |
| Bun worker termination quirks with QuickJS (documented by Pi). | A cap of 4 workers, `acquireWorker` accounting, and a long-lived daemon. |
| Models write wrong code for tools with no output schema. | JSON-text auto-parse, observed shapes in `describe`, "did you mean" errors. |
| Cross-server data exfiltration through code mode. | §13. |
| Executor or Cloudflare (MCP Server Portals with progressive discovery) ship this first. | Stay small: native app, Keychain, client import, Pi-compatible code mode. Those are the differences. |

**Open questions**

1. **Minimum macOS:** default 15. Not confirmed yet.
2. **When to offer the fork upstream** to Pi (#10416). Default: once M1's tests
   pass on your servers, as a separate decision.
