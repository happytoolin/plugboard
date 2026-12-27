<div align="center">

<img src="docs/icon.webp" width="128" alt="Plugboard's icon: a blue and an orange cable plug into a panel of nine jacks">

# Plugboard

**One home for all your MCP servers, on your Mac.**

[![CI](https://github.com/happytoolin/plugboard/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/happytoolin/plugboard/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/happytoolin/plugboard?include_prereleases&label=release)](https://github.com/happytoolin/plugboard/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![macOS 15 or later](https://img.shields.io/badge/macOS-15%2B-black?logo=apple)](#install)

[Install](#install) · [Get started](#get-started) · [What it looks like](#what-it-looks-like) · [Staying in control](#staying-in-control) · [Privacy](#private-by-default) · [Reference](docs/reference.md)

</div>

![Plugboard's Overview: what needs you, what is worth a look, the last 24 hours, and the servers used most](docs/screenshots/overview.png)

Connect GitHub, Datadog, ClickHouse, Linear, and the rest once. Every agent you use gets them all
through one connection, writes small scripts instead of dozens of tool calls, and asks you before
anything risky.

Works with **Claude Code**, **Codex**, **Cursor**, **Pi**, **Claude Desktop**, **Devin**, and
**T3 Code**.

> [!NOTE]
> Plugboard is an early alpha. Commands and settings can still change.

## Why

- **Connect once.** Sign in to each server once, in Plugboard. Every agent shares it: no copying
  URLs and keys into five config files.
- **Agents spend fewer tokens.** Instead of loading hundreds of tool definitions, agents see four
  tools: search, describe, call, and execute. They write a short script that calls your servers and
  returns only what matters, so a 100 KB log search reaches the agent as a few lines.
- **You stay in charge.** Mark a server read-only, ask before a tool runs, or block it. Risky calls
  wait for your answer in the agent's window or in Plugboard.
- **See what happened.** Every run, every call, what was sent and what came back, in plain words.

## Install

Plugboard runs on macOS 15 or later, on Apple silicon and Intel. It is a Mac app and a small command,
`plug`, that runs in the background.

```sh
brew install --cask happytoolin/happytap/plugboard
```

Then open Plugboard. It offers to install `plug` for you and to start it at login.

Or download `Plugboard-….zip` from the [releases](https://github.com/happytoolin/plugboard/releases),
unzip it, and move the app to Applications. It isn't notarized by Apple yet, so macOS blocks a
downloaded copy the first time: allow it in System Settings → Privacy & Security → **Open Anyway**.
The command alone, and how to check a download, are in [the reference](docs/reference.md#install-a-release).

<details>
<summary>Build it from source</summary>

With [Bun](https://bun.sh) and Xcode 26:

```sh
git clone https://github.com/happytoolin/plugboard && cd plugboard
bun install
app/build.sh --install               # the Mac app, in ~/Applications
bun run --cwd daemon install-local   # only the command, in ~/.local/bin
```

</details>

## Get started

```sh
plug add linear https://mcp.linear.app/mcp --auth oauth
plug auth linear                    # sign in, in your browser
plug discover datadog               # find servers, the companies' own first
plug import                         # list servers your agents already set up; --all moves them in
plug connect claude-code            # or codex, cursor, pi, claude-desktop, devin, t3-code
```

Everything here is also in the app: **Discover**, **Servers → Add**, **Import**, and **Agents → Connect**.

## What it looks like

**Activity** shows each run as steps: the calls in order, what was sent, the reply's own message,
and how many tokens the run saved.

![A run in Activity: five calls across Datadog, Sentry, GitHub, and Linear](docs/screenshots/activity.png)

**Approvals** come to you, with the agent's arguments and the script that made the call. Allow it
once, for 8 hours, or for good. The first answer wins, here or in the agent's own window.

<p align="center"><img src="docs/screenshots/approval.png" width="480" alt="An approval: Claude Code wants to merge a pull request on GitHub"></p>

**Servers** come from Discover, where well-known companies' own servers are listed first, from the
agents you already use, or by URL or command. Each has its own sign-in, a status with a button that
fixes what is wrong, and tools you can turn off or set to ask first.

![Servers: GitHub, Datadog, ClickHouse, Linear, Supabase, Sentry, PostHog, and Notion needing a sign-in](docs/screenshots/servers.png)

![GitHub's page: its status, its URL, and each tool with its policy](docs/screenshots/server.png)

## How agents use it

Agents find tools with search, then write a script against your servers as if each were a library:

```js
const [errors, issues] = await Promise.all([
  tools.datadog.search_datadog_logs({ query: "service:checkout status:error", from: "now-1h" }),
  tools.sentry.search_issues({ organizationSlug: "acme", query: "is:unresolved checkout" }),
]);
const pr = await tools.github.get_pull_request({ owner: "acme", repo: "storefront", pullNumber: 482 });
return { errors: errors.length, topIssue: issues[0].title, suspect: pr.title };
```

Arguments are checked against each tool's schema before anything is sent, errors say which tool
failed and why, and only what the script returns reaches the agent.

## Staying in control

- **Policies:** allow, ask first, or block, per server or per tool. Tools a server marks as able to
  delete or overwrite data ask first.
- **Read-only servers:** tools marked read-only run, and so do SQL that only reads and tools whose
  name says they only read. Anything else asks you first.
- **Events:** follow what happens on your servers (a new issue, a failed deploy) with a switch
  in the app: notifications for you, and the events kept for agents.
- **Fewer questions:** allow a tool for 8 hours or for good from the agent's own window, one
  question per script, and after you allow a tool 3 times in a row Plugboard stops asking, for
  every agent (the app can make it ask again).
- **A safety review** of every server's tools, with no AI involved: what can run any code or SQL,
  touch secrets, or is mislabelled.
- **Rules, masks, and limits** per tool: block certain arguments, hide fields like emails before
  anyone sees them, cap calls per hour.
- **Agents can tune Plugboard, but not loosen it.** Tightening happens at once; anything looser asks
  you first, and you can lock settings entirely.

## Private by default

Plugboard listens only on your Mac. Sign-ins and secrets stay in your keychain-backed vault, agents
never see secret values, and the activity log and traces stay in
`~/Library/Application Support/Plugboard` unless you point them at your own OpenTelemetry endpoint.

## Learn more

- [Reference](docs/reference.md): every command, tool settings and hooks, toolkits, approvals,
  connecting agents by URL, and debugging with traces.
- [Changelog](CHANGELOG.md): what is new in each version.
- [Design notes](PLAN.md) and [evals](evals/README.md), for contributors.

Found a bug, or missing something? [Open an issue](https://github.com/happytoolin/plugboard/issues).

The screenshots use made-up data. The names and logos in them belong to their companies, which have
no part in Plugboard.

## License

[MIT](LICENSE). The MCP client in [`packages/mcp`](packages/mcp/NOTICE.md) is a fork of
[pi-mcp](https://github.com/earendil-works/pi), and scripts run on its `pi-codemode`; both are MIT too.
Each build carries the licenses of everything inside it, in `THIRD_PARTY_NOTICES.txt`.
