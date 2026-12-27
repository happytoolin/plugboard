<div align="center">

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/icon.png">
  <img src="docs/icon.webp" width="144" alt="Plugboard's icon: a blue and an orange cable plug into a panel of nine jacks">
</picture>

# Plugboard

### One home for all your MCP servers, on your Mac.

Connect each server once. Every agent gets them all, writes small scripts instead of<br>dozens of tool calls, and asks you before anything risky.

[![Release](https://img.shields.io/github/v/release/happytoolin/plugboard?include_prereleases&label=release&color=ff8a3d&style=flat-square&labelColor=1b2550)](https://github.com/happytoolin/plugboard/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/happytoolin/plugboard/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white&style=flat-square&labelColor=1b2550)](https://github.com/happytoolin/plugboard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-3fb2ff?style=flat-square&labelColor=1b2550)](LICENSE)
[![Homebrew](https://img.shields.io/badge/homebrew-happytap-ff8a3d?logo=homebrew&logoColor=white&style=flat-square&labelColor=1b2550)](#install)<br>
[![macOS 15 or later](https://img.shields.io/badge/macOS-15%2B-3fb2ff?logo=apple&logoColor=white&style=flat-square&labelColor=1b2550)](#install)
[![Apple silicon and Intel](https://img.shields.io/badge/Apple_silicon_%26_Intel-universal-3fb2ff?style=flat-square&labelColor=1b2550)](#install)
[![MCP 2025-11-25 and 2026-07-28](https://img.shields.io/badge/MCP-2025--11--25_%7C_2026--07--28-3fb2ff?logo=modelcontextprotocol&logoColor=white&style=flat-square&labelColor=1b2550)](https://modelcontextprotocol.io)

[**Install**](#install) · [Get started](#get-started) · [Features](#features) · [Tour](#tour) · [Staying in control](#staying-in-control) · [Privacy](#privacy) · [Reference](docs/reference.md)

<a href="docs/video/plugboard.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/overview.png">
    <img src="docs/video/plugboard.webp" width="100%" alt="Plugboard in 34 seconds: eight servers plug into it, every agent gets them all, an agent writes one script instead of a dozen calls, a misspelled argument is caught and corrected, the agent suggests improvements that you approve, a risky call waits for an answer, and Activity shows the run">
  </picture>
</a>

<sub>[Watch it in full quality, with sound](docs/video/plugboard.mp4)</sub>

</div>

> [!NOTE]
> Plugboard is early. Commands and settings can still change.

## Works with

<table align="center">
  <tr>
    <td align="center" width="120"><img src="docs/logos/claude.svg" width="44" height="44" alt=""><br><sub>Claude Code</sub></td>
    <td align="center" width="120"><img src="docs/logos/claude.svg" width="44" height="44" alt=""><br><sub>Claude Desktop</sub></td>
    <td align="center" width="120"><img src="docs/logos/codex.svg" width="44" height="44" alt=""><br><sub>Codex</sub></td>
    <td align="center" width="120"><img src="docs/logos/cursor.svg" width="44" height="44" alt=""><br><sub>Cursor</sub></td>
    <td align="center" width="120"><img src="docs/logos/t3.svg" width="44" height="44" alt=""><br><sub>T3 Code</sub></td>
    <td align="center" width="120"><img src="docs/logos/devin.png" width="44" height="44" alt=""><br><sub>Devin</sub></td>
    <td align="center" width="120"><img src="docs/logos/pi.svg" width="44" height="44" alt=""><br><sub>Pi</sub></td>
  </tr>
</table>

Any other MCP client connects by [command or URL](docs/reference.md#connecting-agents).

## Features

<table>
  <tr><td width="190"><b>Connect once</b></td><td>Sign in to each server once, in Plugboard. No copying URLs and keys into five config files.</td></tr>
  <tr><td width="190"><b>Fewer tokens</b></td><td>Agents see four tools instead of hundreds. They write a short script that calls your servers and returns only what matters, so a 100 KB log search reaches the agent as a few lines.</td></tr>
  <tr><td width="190"><b>You stay in charge</b></td><td>Mark a server read-only, ask before a tool runs, or block it. Risky calls wait for your answer.</td></tr>
  <tr><td width="190"><b>Mistakes stop early</b></td><td>Every call is checked before it is sent. A wrong name or argument comes back with what it should have been, so the agent corrects itself.</td></tr>
  <tr><td width="190"><b>Tools get better</b></td><td>Your agent studies what keeps failing and suggests notes, saved scripts, and shorter replies. Nothing changes until you approve it.</td></tr>
  <tr><td width="190"><b>See what happened</b></td><td>Every run and every call: what was sent, what came back, and how many tokens it saved.</td></tr>
  <tr><td width="190"><b>Find servers fast</b></td><td>Discover lists well-known companies' own servers first, then the MCP Registry. Import brings in the ones your agents already use.</td></tr>
  <tr><td width="190"><b>Private by default</b></td><td>It listens only on your Mac. Agents never see your keys.</td></tr>
</table>

## Install

```sh
brew install --cask happytoolin/happytap/plugboard
```

Open Plugboard, and it offers to install its `plug` command and start it at login.
It needs macOS 15 or later.

<details>
<summary><b>Download it instead</b></summary>
<br>

Get the DMG for your Mac from the [releases](https://github.com/happytoolin/plugboard/releases), and drag
Plugboard to Applications:

- `apple-silicon`: M1 or later
- `intel`
- `universal`: both, at twice the size

It isn't notarized by Apple yet, so macOS blocks a downloaded copy the first time: allow it in System Settings → Privacy & Security → **Open Anyway**.

The command alone, and how to check a download, are in [the reference](docs/reference.md#install-a-release).

</details>

<details>
<summary><b>Build it from source</b></summary>
<br>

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

## Tour

**Overview** says what needs you, what is worth a look, and how the last day went.

![Plugboard's Overview: what needs you, what is worth a look, the last 24 hours, and the servers used most](docs/screenshots/overview.png)

**Activity** shows each run as steps: the calls in order, what was sent, the reply's own message, and
how many tokens the run saved.

![A run in Activity: five calls across Datadog, Sentry, GitHub, and Linear](docs/screenshots/activity.png)

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/servers.png" alt="Servers: GitHub, Datadog, ClickHouse, Linear, Supabase, Sentry, PostHog, and Notion needing a sign-in"><br><b>Servers.</b> Each has its own sign-in, and a status with a button that fixes what is wrong.</td>
    <td width="50%" valign="top"><img src="docs/screenshots/server.png" alt="GitHub's page: its status, its URL, and each tool with its policy"><br><b>Tools.</b> Turn one off, or set it to ask first.</td>
  </tr>
</table>

<p align="center"><img src="docs/screenshots/approval.png" width="480" alt="An approval: Claude Code wants to merge a pull request on GitHub"></p>

**Approvals** come to you with the agent's arguments and the script that made the call. Allow it once,
for 8 hours, or for good. The first answer wins, here or in the agent's own window.

## Staying in control

<table>
  <tr><td width="190"><b>Policies</b></td><td>Allow, ask first, or block, per server or per tool. Tools a server marks as able to delete or overwrite data ask first.</td></tr>
  <tr><td width="190"><b>Read-only servers</b></td><td>Tools marked read-only run, and so do SQL that only reads and tools whose name says they only read. Anything else asks you first.</td></tr>
  <tr><td width="190"><b>Fewer questions</b></td><td>Allow a tool for 8 hours or for good, and answer one question per script. After you allow a tool 3 times in a row Plugboard stops asking, for every agent; the app can make it ask again.</td></tr>
  <tr><td width="190"><b>Safety review</b></td><td>Every server's tools are checked, with no AI involved: what can run any code or SQL, touch secrets, or is mislabelled.</td></tr>
  <tr><td width="190"><b>Rules, masks, limits</b></td><td>Block certain arguments, hide fields like emails before anyone sees them, cap calls per hour.</td></tr>
  <tr><td width="190"><b>Events</b></td><td>Follow what happens on your servers, like a new issue or a failed deploy: a notification for you, and the event kept for agents.</td></tr>
  <tr><td width="190"><b>Agents can't loosen it</b></td><td>An agent can tighten Plugboard at once. Anything looser asks you first, and you can lock settings entirely.</td></tr>
</table>

## Privacy

- Plugboard listens only on your Mac.
- Sign-ins and keys are encrypted, with a key kept in your login keychain. Agents never see them.
- The activity log and traces stay in `~/Library/Application Support/Plugboard`, unless you point them
  at your own OpenTelemetry endpoint.

## Learn more

- [**Reference**](docs/reference.md): every command, tool settings and hooks, toolkits, approvals,
  connecting agents by URL, and debugging with traces.
- [**Changelog**](CHANGELOG.md): what is new in each version.
- [**Design notes**](PLAN.md) and [**evals**](evals/README.md), for contributors.

Found a bug, or missing something? [Open an issue](https://github.com/happytoolin/plugboard/issues).

## License

[MIT](LICENSE). The MCP client in [`packages/mcp`](packages/mcp/NOTICE.md) is a fork of
[pi-mcp](https://github.com/earendil-works/pi), and scripts run on its `pi-codemode`; both are MIT too.
Each build carries the licenses of everything inside it, in `THIRD_PARTY_NOTICES.txt`.

<sub>The pictures use made-up data. Names and logos belong to their companies, which have no part in
Plugboard. The film started from [viral-hook-launch](https://github.com/atharvamhaske/viral-hook-launch) (MIT).</sub>
