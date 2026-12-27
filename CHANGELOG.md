# Changelog

What changed in each version of Plugboard, for the people who use it. A release's notes come from here.

## 0.0.1

The first release after the 0.1.0-alpha.1 preview. Numbering starts over here, so this one is the newer of the two.
New to Plugboard? The [README](https://github.com/happytoolin/plugboard#readme) shows what it does.

- **DMGs:** one for Apple silicon, one for Intel, and one for both. For one kind of Mac it is a download of
  under 30 MB, where the first alpha was 92 MB. Homebrew picks the right one.
- `plug` leaves out the parts of its runtime it doesn't use, so it takes less space once installed too.

## 0.1.0-alpha.1

The first release, for trying out. Commands and settings can still change.

- **One connection for every server.** Sign in to each MCP server once; Claude Code, Codex, Cursor, Pi,
  Claude Desktop, Devin, and T3 Code all reach them through Plugboard.
- **Scripts instead of tool calls.** Agents see four tools (search, describe, call, execute) and write
  short scripts, so only what matters comes back to them.
- **Discover** lists well-known companies' own servers first, then the MCP Registry and the
  directories of Claude and ChatGPT. **Import** moves in the servers your agents already have.
- **Approvals** in the agent's window or in the Mac app: once, for 8 hours, or for good. Policies per
  server and per tool, and read-only servers.
- **Activity** shows every run and call: what was sent, what came back, and the tokens saved.
- **Sign-ins and keys** stay on your Mac, encrypted with a key in your login keychain.
