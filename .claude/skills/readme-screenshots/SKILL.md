---
name: readme-screenshots
description: Update Plugboard's README and its screenshots of the Mac app from made-up demo data. Use when asked to refresh, retake, or add README screenshots, change what the demo setup shows (servers, runs, numbers), or rewrite the README's user-facing pages, so no real servers, runs, company names, or secrets end up in the repository.
---

# README and screenshots

The README (`README.md`) is the short, friendly page for users; everything detailed lives in
`docs/reference.md`. Screenshots in `docs/screenshots/` are taken from **made-up data only**, never
from the user's own daemon.

## Rules

- **Never screenshot real data.** No real servers, runs, team or company names, project ids,
  tokens, or URLs from the user's setup. The demo uses the fictional company `acme` and repo
  `acme/storefront`.
- **Real MCP servers, fake calls.** Use well-known official MCP servers by their real endpoint and
  real tool names, with made-up arguments and replies. Current set: GitHub, Datadog, ClickHouse,
  Linear, Supabase, Sentry, PostHog, and Notion (shown needing a sign-in).
- **Don't show Vercel** (the user asked for it to stay out of the README and screenshots).
- **Keep numbers consistent.** The Overview's totals (runs, calls, tokens saved, calls per server)
  are set together in the demo; change them together.
- **README tone:** plain words for users, no internals (no PLAN, release process, or test details
  above the "Learn more" links). Move detail to `docs/reference.md` rather than deleting it.

## Where things are

- `app/Sources/Plugboard/FixturesDemo.swift`: the demo setup (`PLUGBOARD_FIXTURES=demo`): servers,
  agents, runs with their traces (`demoRuns()`), Overview totals, insights, the running strip, and
  the approval panel's request (`PLUGBOARD_DEMO_APPROVAL`).
- `app/Sources/Plugboard/ApprovalPanel.swift`: `Approval.demo`, the sample approval (a GitHub merge).
- `docs/screenshots/icons/<server>.img`: server icons the demo loads (`PLUGBOARD_DEMO_ICONS`).
  A new server needs its icon here (copy it from `~/Library/Application Support/Plugboard/icons`,
  or download the service's public favicon or logo).
- `scripts/screenshots.sh`: builds the app and takes each screenshot.

## Retake screenshots

```sh
scripts/screenshots.sh            # all: overview, activity, servers, server, approval
scripts/screenshots.sh activity   # one
```

The script quits a running Plugboard and opens it again afterwards. It opens the app off screen once
per shot with the demo data and the sidebar hidden (snapshots can't draw its glass), and copies the
window's PNG into `docs/screenshots/<name>.png`. Each shot sets its own window height to avoid empty
space.

Then **look at every image** (Read the PNG) before committing: check names, numbers, status dots,
cut-off text, and that nothing real slipped in. If a shot is missing, the script prints the windows
it did find; a server page's window has the server's proper name (GitHub, not github).

The pictures are always dark (`PLUGBOARD_SNAPSHOT_LOOK=dark`), whatever this Mac is set to. On switches come out grey:
off screen, macOS draws them as in a window that isn't in front.

## Add a screenshot

1. Make the page show what you want through the demo data, or the existing snapshot variables:
   `PLUGBOARD_SECTION=<page>`, `PLUGBOARD_SERVER=<name>`, `PLUGBOARD_RUN=<run id>`,
   `PLUGBOARD_EXPAND=2` (open the first call), `PLUGBOARD_SHEET=add|import`,
   `PLUGBOARD_SNAPSHOT_WIDTH/HEIGHT`.
2. Add a `take <name> && { shot <name> <window title> … || true; }` line to `scripts/screenshots.sh`.
3. Run it, look at the image, and reference it from the README with alt text that says what it shows.

## Change the demo

- Add a run in `demoRuns()` with `runs.append(DemoRun(…))`. Give it real tool names
  (`server__tool`), plausible arguments, and a reply. Keep closures typed
  (`(n: Int) -> [String: Any] in …`) and long literals split up: Swift's type checker times out on
  large untyped dictionary literals.
- A reply with `"status": "error"`, `"ok": false`, or an `error` field shows as amber ("reply reports
  an error"); avoid those fields unless that's the point.
- After changing Swift, run `swift test --package-path app` before retaking screenshots.

Commit the code, the images, and the README together.
