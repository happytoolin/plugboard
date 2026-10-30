# Plugboard

One local hub for all your MCP servers. Connect each server once, and every agent
(Claude Code, Cursor, Codex, Pi, Claude Desktop) gets one endpoint with Pi-style
code mode. Includes a small CLI (`plug`) and a native Mac app.

Status: early. See [PLAN.md](PLAN.md) for the design and milestones.

## Layout

- `daemon/`: the `plug` daemon and CLI (TypeScript, Bun, compiled to one binary).
- `packages/`: forked libraries (the pi-mcp fork lands here in M1).
- `spikes/`: throwaway experiments and their findings.

## Develop

```sh
bun install
bun run dev -- --help   # run the CLI from source
bun run build           # compile daemon/dist/plug
```

## License

MIT
