# Plugboard reference

One local hub for all your MCP servers. Connect each server once, and every agent
(Claude Code, Cursor, Codex, Pi, Claude Desktop, Devin, T3 Code) gets one endpoint with Pi-style
code mode. Includes a small CLI (`plug`) and a native Mac app.

Status: early. See [PLAN.md](../PLAN.md) for the design and milestones.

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
plug connect claude-code             # or: codex, cursor, pi, claude-desktop, devin, t3-code
plug import                          # list servers already set up in other clients; plug import --all adds them
```

Find servers in the official MCP Registry with `plug discover [query]`, and add one with `plug discover add <registry name>`. Well-known companies’ own servers come first, from a hand-checked list (`daemon/src/cli/known-servers.ts`) that also has companies missing from the registry; ✓ marks those. The registry itself only proves who owns a domain. A search also covers Claude’s and ChatGPT’s directories, through the open catalog of integrations.sh.

A server that moved gets its new address with `plug edit <server> --url <url>`; its note, rules, and key stay, and its sign-in is asked for again. Slack, HubSpot, Box, and Dropbox let in only apps they know: make one there with the redirect URL Plugboard shows, then `plug edit <server> --client-id <id> --client-secret -` (the secret on stdin; it goes to the vault) and `plug auth <server>`. Plugboard keeps the popular list for a day and each search for an hour, and shows the last copy while the registry can't be reached; `--refresh` asks again.

`install-local` replaces the binary by renaming a new file over it. Copying onto the installed
binary in place makes macOS kill every later run of it (its code signature is cached per file).

### Install a release

```sh
brew install --cask happytoolin/happytap/plugboard
```

Homebrew installs the app; open it once, and it installs `plug`. `brew uninstall --zap` also stops the
daemon and removes `plug`, its settings, and its data.

Without Homebrew: each release on GitHub has `plug-X.Y.Z-macos-universal.tar.gz` (the CLI, for Apple silicon and
Intel), the app as `Plugboard-X.Y.Z-apple-silicon.dmg`, `-intel.dmg`, and `-universal.dmg` (both, at twice
the size), and `SHA256SUMS`. The app carries `plug` too, and offers to
install it in `~/.local/bin` when it isn't there: with the app, the first line below isn't needed.

```sh
mkdir -p ~/.local/bin && tar -xzf plug-*-macos-universal.tar.gz -C ~/.local/bin plug
open Plugboard-*.dmg   # then drag Plugboard to Applications
```

Releases are signed ad hoc until a Developer ID certificate is set up, so macOS blocks a downloaded
copy the first time. Open the app once, then allow it in System Settings → Privacy & Security → Open
Anyway. In a terminal: `xattr -dr com.apple.quarantine /Applications/Plugboard.app`, and
`xattr -d com.apple.quarantine ~/.local/bin/plug` for the CLI alone.

To check that a file was built from this repository, by its release workflow:

```sh
gh attestation verify Plugboard-*.dmg -R happytoolin/plugboard
```

### Release a version

Write what changed in `CHANGELOG.md` under `## 0.2.0` (it becomes the release's notes), commit, then
from `main`:

```sh
scripts/release.sh 0.2.0   # sets the version, commits, tags v0.2.0, pushes
```

A preview is `0.2.0-alpha.1` (or `-beta.1`): GitHub marks it as a pre-release, and the app offers the
finished version as an update to it.

The tag starts `.github/workflows/release.yml`. It runs the tests (`ci.yml`) and builds both side by
side, tests the built `plug` on Apple silicon and on Intel, publishes the release with checksums and a build attestation, and points the Homebrew cask in
`happytoolin/homebrew-happytap` at it. That last step needs the `HOMEBREW_TAP_GITHUB_TOKEN` secret;
without it, run `scripts/brew.sh 0.2.0` afterwards. Run the workflow by hand
(`gh workflow run release.yml`) to build without publishing; the files are kept as the run's artifact.

With the `MACOS_CERTIFICATE`, `MACOS_CERTIFICATE_PASSWORD`, and `MACOS_SIGN_IDENTITY` secrets it signs
with a Developer ID, and with `APPLE_ID`, `APPLE_TEAM_ID`, and `APPLE_APP_PASSWORD` too it notarizes
(see the comment at the top of the workflow).

`THIRD_PARTY_NOTICES.txt`, in the app and next to the CLI, holds the licenses of what `plug` is made
of. `daemon/scripts/notices.ts` writes it at every build, from the installed packages and
`daemon/licenses/`; update `licenses/bun.md` when Bun's version changes.

`plug` is a copy of Bun with Plugboard's code in it. `daemon/scripts/build.ts` leaves out the parts of Bun it doesn't use,
more than half of it. `bun run --cwd daemon test:binary` runs the test suite against the built `plug`, to
catch a part that was needed after all. `scripts/package.sh` makes the DMGs; `scripts/dmg-layout.py` lays out
their window.

## Mac app

```sh
app/build.sh --install   # builds, signs ad hoc, installs ~/Applications/Plugboard.app, opens it
```

`--universal` builds for Apple silicon and Intel in one binary, as releases do.

The icon (`app/AppIcon.icon`) opens in Icon Composer. Building it needs Xcode's `actool`.

- **Overview:** what is running now; the last 24 hours as three numbers (tokens saved, runs, failed
  calls); the servers used most; what needs you, when something does; and up to three things worth a
  look, each opening the runs behind it.
- **Servers:** each with its own icon, status, and a Sign In or Set Secret button; add a server
  by URL, command, or pasted JSON; import the ones your agents already use.
- **Activity:** filters by agent, server, or failures, and a timeline grouped by day and agent session;
  runs in a row that use the same tools fold together. A run opens beside the list: how many tokens it
  saved, then each call as a card in order (its server, its name in words, how long it took, its reply's
  size). A card opens to what was sent, as labelled fields, and the reply, its own message first.
  Calls that failed open by themselves; a reply that reports an error is marked amber. The plumbing
  around a run is in the card menu. Then its script and output. Up and Down move through runs; Escape
  closes one.
- **Agents:** connect Claude Code, Codex, Cursor, Pi, Claude Desktop, Devin, or T3 Code with one button.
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

## Tool settings

Settings for the tools matching an id pattern, in the config or with `plug set`:

```sh
plug set linear__save_issue defaults '{"team": "ENG"}'
plug set linear__save_issue rules '[{"if": {"team": {"not": "ENG"}}, "then": "deny", "reason": "ENG only"}]'
plug set "supabase__*" mask '["email", "user.phone", "/sk-[A-Za-z0-9]+/"]'
plug set "slack__send_*" limit 20/h
plug set github__search_code description "Search code in one repository. Pass owner and repo, not a URL."
plug settings
```

- **defaults** are filled in when a call leaves them out, and shown to agents as defaults.
- **rules** look at the arguments: a value, or `in`, `notIn`, `not`, `matches`, `contains`, `missing`.
  The first rule that matches decides, and rules only tighten (they can't allow what the policy asks
  or blocks).
- **mask** hides a key anywhere, a path, or text matching `/regex/`, as the result arrives, so neither
  scripts, the model, nor traces see it.
- **limit** caps calls per second, minute, hour, or day. **description** replaces what agents read.

**Hooks** are a few lines of JavaScript run around each call, in a sandbox with no network or files:

```sh
plug set linear__save_issue before 'if (!args.labels) args.labels = ["from-agent"]; return args'
plug set "slack__send_*" before 'if (/#general/.test(args.channel)) block("Not in #general"); return args'
plug set github__list_commits after 'return result.slice(0, 10)'
plug set linear__save_issue before @hooks/linear.js
```

`before` gets `args` and returns new ones (or nothing to keep them), or calls `block("why")`. `after`
gets `result` and `args` and returns a new result. They run inside scripts too, rules and masks still
apply after them, and an agent changing a hook always asks you first.

**New arguments** (`params`) add arguments the server doesn't have. Agents see them on the tool; a
before hook turns them into the server's own; Plugboard drops them before the call, so the server
never sees them. Argument rules and after hooks see them too.

```sh
plug set datadog__search_logs params '{"hours": {"type": "integer", "description": "How many hours back", "required": true}}'
plug set datadog__search_logs before 'args.from = new Date(Date.now() - args.hours * 3600000).toISOString(); return args'
```

They're checked as given (required, type, `enum`), and the server's own argument of the same name
wins. An agent adding or changing one asks you first; removing one doesn't.

## Toolkits, prompts, and event commands

- **Toolkits** group tools across servers: `plug toolkit set oncall "datadog__*" sentry__search_issues`.
  Agents list one with `search({ query: "", server: "oncall" })`.
- **Your own prompts** show in agents as slash commands (`/mcp__plugboard__triage` in Claude Code):
  `plug prompt set triage '{"text": "Look at {{service}}\'s errors in the last hour.", "arguments": [{"name": "service", "required": true}]}'`.
- **Event commands** run when an approval is waiting, a server goes down or comes back, an agent
  proposes something, Plugboard starts allowing a tool you kept approving (`policy.learned`), or
  an event you follow comes in and its "Run My Event Command" is on (`server.event`; the event's
  data is in the JSON). Then `plug event test approval.waiting` tries it:

  ```sh
  plug event set approval.waiting 'osascript -e "on run argv" -e "display notification (item 1 of argv) with title \"Plugboard\"" -e "end run" "$PLUG_MESSAGE"'
  ```

  The command gets the event as JSON on stdin, and `$PLUG_EVENT`, `$PLUG_SERVER`, `$PLUG_TOOL`,
  `$PLUG_CLIENT`, `$PLUG_MESSAGE`. Treat those as untrusted text (an agent's name, a server's error):
  pass them as arguments, never paste them into script source. Only you set these.

## Agents can configure Plugboard

Agents change Plugboard's settings with its own tools: servers, tools, policies, tool settings
(`plugboard__set_tool_settings`), toolkits, prompts, and proposals. A tool's description is yours:
agents propose a note instead. Event commands are the exception: they run shell commands, so only you set them. Changes
that only tighten happen at once. Anything that loosens (turning on, allowing, a new default, a
dropped rule or mask, a raised limit, a new argument) asks you first, showing the agent's
reason.

Once things are set up, lock them: in the app, **Settings → Agent Access**:

- **Ask before agents get more access** (the default).
- **Ask before every change.**
- **Don’t allow changes:** agents can read settings but not change them, and the tools that change things are
  hidden from them.

Only the app changes this; there is no CLI command, so an agent can't unlock it by running one. Making
it looser asks for Touch ID or your password. It covers what agents do through Plugboard; an agent
with an unrestricted shell can still edit files as you, which its own sandbox or permissions should
prevent.

## Connecting agents

`plug connect <client>` adds Plugboard to Claude Code, Codex, Cursor, Pi, Claude Desktop, Devin, or T3 Code as the
stdio command `plug mcp`. Devin (Devin Local and the Devin CLI) gets it in
`~/.config/devin/mcp_config.json` and loads it in its next session. T3 Code gets it in
`~/.t3/userdata/settings.json` (or under `T3CODE_HOME`) and gives it to the agents it runs from their next
session on; their runs show under each agent's own name. Claude Desktop reads its settings
only when it starts: if it was already open, `plug connect` says "restart to load", and
`plug connect claude-desktop --restart` (or the Restart button in the app) quits and reopens it. Pi gets Plugboard's four tools directly
(`"exposure": "direct"`): inside Pi's own code mode, agents nested one script in another and, in
evals, took twice the turns and nearly three times the tokens.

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

## Scripts

Agents write scripts against your servers as if each were a library:

```js
const [issues, monitors] = await Promise.all([
  tools.linear.list_issues({ team: "ENG", state: "open" }),
  tools.datadog.list_monitors({ status: "alert" }),
]);
return issues.filter((issue) => monitors.some((m) => m.name.includes(issue.identifier)));
```

- `tools.<server>.<tool>(args)`, or the flat id `tools.linear__list_issues(args)`. A misspelled
  tool gets "did you mean" within its server.
- Arguments are checked against the tool's schema before the call is sent: a missing or misspelled
  argument, a wrong type, or a value outside its list fails at once and says what to change.
- Results are typed. For tools that declare no result type, Plugboard learns one from real results
  (fields seen only sometimes become optional) and shows it in `describe`.
- Errors name the tool (`linear__get_issue: Entity not found`), and a script that misreads a result
  ("cannot read properties of undefined") is shown the shapes it actually got.

## Hubs and servers with code mode of their own

Some MCP servers are hubs themselves. Plugboard recognizes two kinds:

- **Gateways** (Executor in passthrough mode: `integrations`, `search`, `invoke`). `plug edit
  executor --unwrap` lists every tool behind it as a Plugboard tool (`executor__linear__list_issues`),
  each called through Executor's `invoke`, with your policies, approvals, notes, and views like any
  other tool. Accounts that don't answer are left out with a warning. `--no-unwrap` goes back.
  Better still, move what Executor connects to into Plugboard (`plug import`, below).

## Moving your agents' MCP servers into Plugboard

`plug import` lists the MCP servers your agents (Claude Code, Codex, Cursor, Claude Desktop, Pi,
Windsurf, Devin, T3 Code, VS Code) set up themselves, and the sources behind Executor. `plug import <name>…` or
`--all` adds them to Plugboard; add `--move` to also turn them off where they came from, so no agent
loads a server twice:

- Codex (`enabled = false`), T3 Code (`"enabled": false`), Windsurf, and Devin (`"disabled": true`) keep the entry, switched off.
- Claude Code, Cursor, Claude Desktop, Pi, and VS Code have no off switch, so the entry is removed.
- Servers that come with an agent (Codex's `computer-use` and `node_repl`) stay where they are.
- Executor is replaced by its sources: each becomes a Plugboard server (one per account), signing in
  with `plug auth <name>` or a key set with `plug secret set`, since sign-ins can't be copied out of
  Executor. Executor itself is switched off only once all its sources are in Plugboard.

Every changed file is backed up first, and `plug import --restore [name…]` puts it back.
- **Code-mode tools** (an `execute` that takes a script: Executor's code mode, Cloudflare's, another
  Plugboard). Search tags them and `describe` tells the agent to send its script straight to the
  tool with `call`, with what the server says about its own script API, instead of nesting one
  script inside another.

`describe` also shows what each server says about itself (its MCP instructions).

## Improving tools

Plugboard records every script and call. Your own agent reads those records and proposes fixes;
you approve them. Plugboard itself runs no AI.

- `plug insights` shows what keeps going wrong: failing tools and their errors, the same call
  failing again and again, slow tools, large results and which of their fields scripts read,
  scripts that keep repeating, searches that found nothing, and how approved changes worked out.
- In Claude Code, `/mcp__plugboard__improve` asks the agent to study these and propose, with
  evidence: **notes** on a tool ("`project` takes the slug, not the id"), **recipes** (a script that
  keeps being written, saved under a name with typed params), and **views** (the fields a direct
  call returns from a tool with large results).
- `plug improve` lists proposals; `plug improve show <id>`, `approve`, `reject`, and `rm` do the rest.
  Nothing changes for agents until you approve it. Each approved change shows how it did since,
  against the week before.

Approved notes appear next to the tool in search and describe, and after its error when a call
fails. Recipes are found by search and run with `call` or `recipes.<name>(args)` in a script; every
call inside one follows your policies and approvals. An agent changes a recipe by proposing it again
under the same name (approving the new version replaces the old one), and proposes removing one
with `remove: true`; `plug improve show` says which it is. A view trims direct calls only; scripts still
get everything.

Plugboard also keeps agents out of trouble on its own:

- The same call (same tool, same arguments) that failed 3 times in 10 minutes is held for 2
  minutes and fails at once with its last error. Changed arguments go through.
- A result too large for the agent's context comes back as an overview: its shape, how long each
  list is, a sample, and a one-line script that reads it. The full result is kept for 30 minutes;
  the agent reads the parts it needs with `execute` and `input_ref`, or `loadRef(ref)`.

## Approvals

When a call needs your answer (a tool that changes data, a tool on a server you marked read-only
that isn't labeled read-only, or a rule set to `ask`), the agent's call waits and Plugboard asks
you:

- **The agent's own window**, when its client can show questions (MCP elicitation): a 2026-07-28
  client gets the question and sends the call again with your answer, while the script waits in the
  daemon; `plug mcp` does the same for 2025 clients. **Accept** allows it for as long as you pick
  (**Just this once**, **For 8 hours**, or **Always**); **Decline** blocks it. Set `approvals.channel` to `"app"` or `"cli"` to keep questions out of agents' windows.
- **The Mac app** shows a panel with the agent, the tool, why it asks, the arguments, and the
  script that made the call: **Allow Once**, **For 8 Hours**, **Always Allow** (saves a rule for
  that tool), or **Deny**. A notification appears too, and the menu bar icon becomes a raised hand.
- **The CLI:** `plug approvals` lists what is waiting; `plug approve <id> [--8h|--always]` and
  `plug deny <id>` answer. Approving only works in a terminal you type in.

**Fewer questions.** Plugboard asks only when it has to, and never loosens a rule or default you set
yourself:

- **SQL that only reads runs.** A tool that runs any SQL (`execute_sql`, `run_select_query`) on a
  read-only server, or one labeled as changing data, runs without asking when its SQL only reads:
  every statement is a SELECT, WITH, SHOW, EXPLAIN, DESCRIBE, or VALUES; nothing inside writes or
  locks (a CTE that deletes, `SELECT … INTO`, `FOR UPDATE`, `EXPLAIN ANALYZE`); and every function
  it calls is one known only to compute a value. Anything unclear asks, and the question says why.
- **Reads by name.** On a read-only server, a tool with no label whose name reads (`list_…`,
  `get_…`, `search_…`) runs, unless the safety review flags it.
- **One question per script.** A script calling the same tool many times asks once. Tools labeled
  destructive still ask for each call.
- **For 8 hours:** that agent runs that tool without asking until the time is up, also across
  restarts. Settings → Approvals lists these grants, each with **Stop**; `plug approvals` lists them too.
- **Learning.** After you allow a tool 3 times in a row, Plugboard allows it from then on (it writes
  the same rule as Always Allow, and runs the `policy.learned` event command if you set one). The
  question tells you beforehand. It never learns tools labeled destructive, tools that run any code
  or SQL or touch secrets, writes on read-only servers, or tools you set to `ask` by name. The app
  shows a notification with **Undo**, and lists learned tools under Settings → Approvals with
  **Keep** and **Ask Again** until you choose. Undo and Ask Again set the tool to `ask` by name, so it isn't learned
  again; `plug policy set <tool> ask` does the same.

The first answer wins. With no answer in 2 minutes (`approvals.timeoutMs`), the call is denied
and the agent is told so. Agents never get a way to approve: they only hear whether they may go
ahead. An agent that can run any shell command as you can also edit Plugboard's config, so keep
your agent's own permission prompts on for shell commands.

**Questions from servers.** A server can ask you something during a call: a short form (confirm a
payment, pick a project) or a link to visit (a sign-in). It goes to the agent's window when its
client can show it, and to the app's panel and `plug approvals` either way; `plug answer <id>
[field=value…]` fills in a form, opens a link, or says no with `--decline`. Questions go to you,
never to the model, and links are shown with their host so a lookalike stands out.

**Long calls, live tool lists, resources, and prompts.**
- A long `execute` tells the agent how far it got (MCP progress: "3 calls done; last: …").
- A server that runs a slow call as a task (the 2026-07-28 Tasks extension) is followed until the
  result is ready; cancelling the call cancels the task.
- A server that says its tools changed is reloaded at once, not at the next check.
- Scripts read servers' resources with `await listResources(server?)` and
  `await readResource(server, uri)`.
- **Events** (the MCP Events extension): a server can say when something happens, like a new
  issue or a finished deploy. Each refresh stores the event types a server offers. Server pages in
  the app list them, each with a switch. When a type is switched on, Plugboard checks for new events
  in the background, keeps them for agents (a week, at most 2,000), and shows each one as a
  notification. The bell menu turns notifications off or runs your `server.event` command instead.
  - From the terminal: `plug events [server]`,
    `plug events follow <server> <event> [arg=value…] [--quiet] [--command]` (for types that take
    arguments), `plug events on|off|rm <id>`, and `plug events recent`.
  - In scripts, agents call `listEvents(server?)`, `subscribeEvent(server, name, args?)`,
    `unsubscribeEvent(id)`, and `recentEvents({ server?, name?, since?, limit? })`. Following an
    event needs the same permission as calling the server's read tools. Your rules and default
    still apply, as for a tool named `<server>__events.<event>`.
  - Plugboard polls an event type when the server offers polling, at the pace the server asks
    for, never closer than 2 seconds apart. Otherwise it keeps a stream open and reopens it, after
    a short random wait, when the stream ends, breaks, or misses three heartbeats.
  - Where each subscription got to is saved, so a restart resumes from there, replaying at most a
    day. Each event is kept once.
  - A subscription the server refuses (unknown event, no access, wrong arguments) stops and says
    why. Event types delivered only by webhook can't be followed: they need an address on the
    internet.
  - Event data comes from outside, and agents are told to read it as data, not as instructions.
  - To try it out: `plug add sample -- node examples/sample-server.mjs` adds a sample server that
    offers a tick every 30 seconds, a message event (`post_message` fires it), a webhook-only
    event, and a skill.
- **Skills** (the MCP Skills extension): a server can publish Agent Skills, which are
  instructions for a task plus their files. Each refresh stores the server's skill list.
  `search` shows matching skills next to tools, and server pages in the app list them. Scripts
  call `listSkills(server?)`, `loadSkill(server, uri)` (which returns the SKILL.md text and the
  skill's other files), and `readSkillFile(server, uri, path)`. A path ending in `/` lists a
  folder. Files are fetched only when read. Before it hands a file out, Plugboard checks the
  file's size and SHA-256 digest against the server's list, and checks that SKILL.md's
  frontmatter matches the list. A file that doesn't match is never used. Files that matched are
  cached in state.db, by server and digest, and the digest is checked again on every read. A
  skill that its server generates ("dynamic") can't be checked: it loads, and the agent is told
  it wasn't checked. Agents are always told which server a skill came from, and Plugboard ignores
  `allowed-tools`. A skill loads only from the server it belongs to.
- Servers' own prompts appear as Plugboard's, named `<server>__<prompt>` (in Claude Code:
  `/mcp__plugboard__linear__triage`).

- **Shortcuts:** ⌘1–⌘5 for Overview, Servers, Activity, Agents, and Discover; ⌘N adds a server, ⇧⌘I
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

## Evals

`evals/` measures what agents spend getting real work done through Plugboard: a search ranking
benchmark, token costs of search and describe, and end-to-end runs in Claude Code and Pi against
your servers (read-only tasks). See [evals/README.md](../evals/README.md).

## Develop

```sh
bun install
bun run dev -- --help   # run the CLI from source
bun run build           # compile daemon/dist/plug
bun test                # from daemon/ (uses its own keychain item, never the real one)
```

## License

MIT (`LICENSE`). `packages/mcp` is a fork of `@earendil-works/pi-mcp` (`packages/mcp/NOTICE.md`), and
builds carry the licenses of everything inside them in `THIRD_PARTY_NOTICES.txt`.
