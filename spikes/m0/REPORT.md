# M0 spike report (2026-10-30)

M0 asked whether the risky parts of PLAN.md work on this Mac with your real servers.
All automated checks pass. One check needs you: signing in to the OAuth servers, so
we can learn which protocol version they speak.

The spike code is in `daemon/src/spike/`. Copy `servers.example.json` to
`servers.local.json` (gitignored) to run it against your own list.

## Results

| Question | Answer | Evidence |
|---|---|---|
| Does pi-codemode run inside a compiled, signed Bun binary? | **Yes.** About 40 ms per script, including the WASM compile. | `plug spike codemode` from `daemon/dist/plug` (63 MB, ad-hoc signed, hardened runtime, JIT entitlements). |
| Can one sandboxed script call two real servers? | **Yes.** AWS (`list_regions`, 37 regions) and DeepWiki (`read_wiki_structure`) ran in parallel in 1.6 s, almost all of it network time. | `plug spike script aws,deepwiki` |
| Does stock pi-mcp do OAuth against your servers? | **Yes, up to the browser step.** Linear: discovery, dynamic client registration, PKCE S256, and the `resource` parameter all worked, and it produced the sign-in URL. | `plug spike auth linear --no-open` |
| Do stdio servers start under launchd? | **Only with the env snapshot.** launchd's PATH is `/usr/bin:/bin:/usr/sbin:/sbin`, so `npx` is "not found". With the login-shell snapshot, Chrome DevTools starts and lists 32 tools. | `plug spike launchd` (a temporary LaunchAgent, removed afterwards) |
| Does SMAppService work with an ad-hoc signed app? | **Yes.** `register()` went straight to `enabled` with no approval prompt, and launchd ran the bundled `plug`. | `spikes/m0/smappservice/` |
| Does the Keychain work from the CLI? | **Yes, with one limit.** `security -i` truncates input lines at 4096 characters, so a value over about 2 KB fails. OAuth state goes over that. | `plug spike keychain` |

## Your servers

The probe used the official SDK in `auto` mode, which tries `server/discover` and
falls back to `initialize`. Full output: `spikes/m0/out/probe.json`.

| Server | Protocol | Auth | Dynamic registration | Client ID metadata doc |
|---|---|---|---|---|
| chrome-devtools (stdio) | 2025-11-25 | none | — | — |
| aws | 2025-06-18 | none | — | — |
| datadog (us5) | unknown (401) | OAuth | yes | no |
| clickhouse-cloud | unknown (401) | OAuth | yes | no |
| vercel | unknown (401) | OAuth | yes | yes |
| linear | **2026-07-28** (also serves 2025-11-25) | OAuth | yes | yes |
| supabase | unknown (401) | OAuth | yes | no |
| posthog | unknown (401) | OAuth | yes | yes |
| intercom | unknown (401) | OAuth | yes | no |
| slack | unknown (401) | OAuth | **no** | **no** |
| render | unknown (401) | OAuth | **no** | **no** |
| laminar | unknown (401) | API key (no OAuth metadata) | — | — |

- **No server answered as 2026-07-28 without a token.** Every OAuth server rejects
  `server/discover` with 401 before saying anything about its version.
- **Linear, after you signed in:**
  - It speaks 2026-07-28 (`linear 1.0.2`, 83 tools). The full connect was two plain
    JSON requests (`server/discover`, `tools/list`) in 229 ms, with no session
    setup.
  - The same server also served all 83 tools to stock pi-mcp over 2025-11-25.
  - So your servers are already dual-era, and Linear is a live test target for
    both sides of the fork.
- **Slack and Render** support neither dynamic registration nor metadata documents.
  They need a pre-registered OAuth client: a `clientId` for each, which means
  creating an app in each provider's console.

## Changes to the plan

1. **Secrets: keychain key plus an encrypted vault.**
   - The Keychain holds one 256-bit key.
   - Secrets live in `~/Library/Application Support/Plugboard/vault.enc`, encrypted
     with AES-256-GCM, mode 0600.
   - Reason: the 2 KB `security -i` limit. Passing values in argv would put them in
     the process list.
   - Also: `security -w` prints non-ASCII values as hex, so even the key is stored
     base64-encoded.
2. **Worker path in the compiled binary.** Pass `"./codemode/worker.ts"` as a string:
   the path relative to the common folder of the build's entry points. A
   `new URL(..., import.meta.url)` points to the wrong place once everything is
   bundled into one file.
3. **Observed output shapes move up in priority (M3).** Neither AWS nor DeepWiki
   declares an `outputSchema`, yet both return `structuredContent`
   (`{content: {result: [...]}}` and `{result: string}`). My first test script
   guessed both wrong. `describe` must show these shapes.
4. **Duplicate tool prefixes (M2).** AWS names its tools `aws___list_regions`, so the
   sandbox name became `aws__aws___list_regions`. Strip a leading `<server>_` from
   the tool name when it repeats the server name.
5. **Env snapshot allowlist works with your setup.** It captures PATH (32 entries,
   including mise node, nix, Homebrew, pnpm) and 9 other variables. Nothing else from
   your shell is saved.
6. **Signing.** No signing certificates are installed. Ad-hoc signing is enough for
   personal use, including SMAppService and the hardened runtime.

## What is left for you

Sign in to a few OAuth servers so the probe can see which protocol version they speak.
This decides how much of the fork's 2026 work matters right away.

```sh
cd ~/Developer/mcp-father
bun daemon/src/main.ts spike auth linear      # opens your browser
bun daemon/src/main.ts spike probe linear     # shows the protocol version with the token
```

Then repeat for `vercel`, `posthog`, `datadog`, and `supabase`.

- Each sign-in registers a public OAuth client named "Plugboard" with that provider.
- Tokens go to the vault, not to Executor.
- Executor's connections are not touched.

## Environment notes

- The Homebrew `python3` and `bun:sqlite` hung when opening Executor's database, even
  a copy. The system `sqlite3` CLI worked. This doesn't matter now that there is no
  Executor import.
- Toolchain: Bun 1.3.13, TypeScript 7.0.2, Swift 6.4, Xcode 27.1.
