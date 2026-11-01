# Plugboard

One local hub for all your MCP servers. Connect each server once, and every agent
(Claude Code, Cursor, Codex, Pi, Claude Desktop) gets one endpoint with Pi-style
code mode. Includes a small CLI (`plug`) and a native Mac app.

Status: early. See [PLAN.md](PLAN.md) for the design and milestones.

## Layout

- `daemon/`: the `plug` daemon and CLI (TypeScript, Bun, compiled to one binary).
- `app/`: the Mac app (SwiftUI, a Swift package wrapped into Plugboard.app by `build.sh`).
- `packages/`: forked libraries (the pi-mcp fork lands here in M1).
- `spikes/`: throwaway experiments and their findings.

## Install (macOS)

```sh
bun install
cd daemon && bun run install-local   # builds, installs ~/.local/bin/plug, restarts the daemon if installed
plug daemon install                  # run the daemon at login (launchd)
plug add linear https://mcp.linear.app/mcp --auth oauth
plug auth linear                     # sign in in the browser
plug connect claude-code             # or: codex, cursor, pi, claude-desktop
plug import                          # list servers already set up in other clients; plug import --all adds them
```

Find servers in the official MCP Registry with `plug discover [query]`, and add one with `plug discover add <registry name>`. Plugboard keeps the popular list for a day and each search for an hour, and shows the last copy while the registry can't be reached; `--refresh` asks again.

`install-local` replaces the binary by renaming a new file over it. Copying onto the installed
binary in place makes macOS kill every later run of it (its code signature is cached per file).

## Mac app

```sh
app/build.sh --install   # builds, signs ad hoc, installs ~/Applications/Plugboard.app, opens it
```

The icon (`app/AppIcon.icon`) opens in Icon Composer. Building it needs Xcode's `actool`.

- **Servers:** each with its own icon, status, and a Sign In or Set Secret button; add a server
  by URL, command, or pasted JSON; import the ones your agents already use.
- **Activity:** each run opens step by step: the tools it called, then each call's arguments,
  result, error, and timing, like `plug trace show`.
- **Agents:** connect Claude Code, Codex, Cursor, Pi, or Claude Desktop with one button.
- **Menu bar:** every server with its icon and status. Settings (⌘,) has **Show in Dock**: turn
  it off and Plugboard lives in the menu bar only.

## Safety review

Every server gets a review of its tools, with no AI involved: what the server's labels say
(reads only, changes data, can delete, no label), and what labels miss:

- tools that run any code, SQL, or command, or make any API request, whatever their label;
- tools whose names suggest they reveal or change secrets;
- labels that disagree with the tool's name.

`plug add` prints a one-line review once the tools load. `plug review [server]` shows the
details and suggestions, and `plug review <server> --apply` applies them. Suggestions only
make things stricter (ask before a tool runs), and never touch a tool you set a rule for. In
the app, each server's page has a **Safety review** section with an Apply button per suggestion,
and adding a server opens its page.

## Connecting agents

`plug connect <client>` adds Plugboard to Claude Code, Codex, Cursor, Pi, or Claude Desktop as the
stdio command `plug mcp`. Claude Desktop reads its settings only when it starts: if it was
already open, `plug connect` says "restart to load", and `plug connect claude-desktop --restart`
(or the Restart button in the app) quits and reopens it.

Clients that connect by URL use the daemon directly. `plug connect --url` prints:

- the URL, `http://127.0.0.1:<port>/mcp`, with the header `Authorization: Bearer <key>`;
- for clients that only take a URL, `http://127.0.0.1:<port>/mcp/<key>`.

The port is picked at random (30000–49151) the first time Plugboard runs and saved as `"port"`
in the config. Change it there if you need a specific one. Agents connected with `plug connect`
follow the change on their own; a URL you pasted somewhere needs pasting again.

The key is the token in `~/Library/Application Support/Plugboard/token`. Treat it like a
password. It never appears in traces: those record the path as `/mcp/{token}`. Only this Mac can
reach the daemon, so Claude's custom connectors (which connect from the internet) can't use it.

## Agents managing Plugboard

Agents get Plugboard's own tools, found with search like any other: `plugboard__list_servers`,
`review_server`, `search_registry`, `add_server`, `change_server`, `change_tool`,
`remove_server`, and `sign_in`. What decides is the direction of the change:

- Reading, and changes that only tighten (turn off, read-only, ask, block), run at once.
- Adding or removing a server, and anything that loosens (turn on, writable, allow, a new note),
  asks you in the approval panel every time, with no "Always Allow". The panel says where a new
  server connects or which program it runs, and shows the agent's reason marked as its claim.
- Secret values never pass through an agent: it uses `${secret:NAME}` and asks you to set it.

In Claude Code, `/mcp__plugboard__review <server>` asks the agent for a second opinion on a
server's tools: it reads the review and the tool descriptions, tightens what should ask, and
asks you before loosening anything.

## Approvals

When a call needs your answer (a tool that changes data, a tool on a server you marked read-only
that isn't labeled read-only, or a rule set to `ask`), the agent's call waits and Plugboard asks
you:

- **The Mac app** shows a panel with the agent, the tool, why it asks, the arguments, and the
  script that made the call: **Allow Once**, **Always Allow** (saves a rule for that tool), or
  **Deny**. A notification appears too, and the menu bar icon becomes a raised hand.
- **The CLI:** `plug approvals` lists what is waiting; `plug approve <id> [--always]` and
  `plug deny <id>` answer. Approving only works in a terminal you type in.

The first answer wins. With no answer in 2 minutes (`approvals.timeoutMs`), the call is denied
and the agent is told so. Agents never get a way to approve: they only hear whether they may go
ahead. An agent that can run any shell command as you can also edit Plugboard's config, so keep
your agent's own permission prompts on for shell commands.

- **Shortcuts:** ⌘1–⌘4 for Servers, Activity, Agents, and Discover; ⌘N adds a server, ⇧⌘I
  imports, ⌘R refreshes. The window reopens on the page you left it on. Back and Forward (⌘[ and ⌘]) retrace the pages and server pages you visited, as in System Settings.
- **Links:** `plugboard://servers/<name>`, `plugboard://activity/<run id>`, `plugboard://agents`,
  `plugboard://discover?q=<search>`, `plugboard://approvals`, `plugboard://settings`. A run's
  context menu copies its link.
- **When something fails,** a banner at the bottom says what and why, with Try Again when it
  helps; a list that didn't load says so in place. Nothing blocks the window.
- **Logs:** the app writes to the system log (Console.app, subsystem `dev.plugboard.app`), or
  `/usr/bin/log stream --level info --predicate 'subsystem == "dev.plugboard.app"'` (zsh has its own `log`).
- **Tests:** `swift test --package-path app`.

Sign-ins start on a Plugboard page that shows where you are going and what is asked, then
continue to the provider; the redirect back shows the result and an Open Plugboard button.
The app talks to the daemon's control API with the same token check as the CLI, and uses `plug`
to add servers, save secrets, connect agents, and import. It needs macOS 15 or later.

## Debugging with traces

Every Plugboard process records OpenTelemetry spans and events in
`~/Library/Application Support/Plugboard/traces.db`. Nothing leaves your Mac unless you set an
OTLP endpoint.

```sh
plug trace                       # recent traces (--server linear, --errors, --slow 2s, --since 1h)
plug trace show <id>             # one trace as a tree: trace id, span id, or execution id from plug log
plug trace events -f             # follow health changes, approvals, reloads, sign-ins
plug trace stats                 # calls, errors, p50 and p95 per tool
plug trace inflight              # spans still open, and spans whose process died
plug trace timeline --since 2m   # every process, in time order (for races)
plug trace sql "select name, duration_us from spans order by start_us desc limit 5"
```

Config (`~/.config/plugboard/config.jsonc`):

```jsonc
"trace": {
  "enabled": true,
  "payloads": "preview",                    // none | preview (2 KB, masked) | full (64 KB, masked)
  "retentionDays": 7,
  "otlpEndpoint": "http://localhost:4318"   // optional: also send to Jaeger, Grafana, Honeycomb
}
```

The standard `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, and `OTEL_SDK_DISABLED` variables
work too. Agents that send `_meta.traceparent` get Plugboard's spans inside their own trace.

## Develop

```sh
bun install
bun run dev -- --help   # run the CLI from source
bun run build           # compile daemon/dist/plug
bun test                # from daemon/ (uses its own keychain item, never the real one)
```

## License

MIT
