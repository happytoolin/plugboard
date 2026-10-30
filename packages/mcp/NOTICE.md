# Origin

This package is a fork of `@earendil-works/pi-mcp` 1.4.0, from the pi monorepo:

- Repository: https://github.com/earendil-works/pi (`packages/mcp`)
- Commit: `318d9add68c341f1605d19e88c15f9c285959664` (2026-10-30)
- License: MIT, Copyright (c) 2025 Mario Zechner (see `LICENSE`)

The OAuth code upstream is adapted from the MIT-licensed Model Context Protocol
TypeScript SDK v1.29.0. Its license is in `LICENSES/`.

## What changed

The goal is protocol 2026-07-28 support while 2025-11-25 servers keep working
(PLAN.md §7a). Changes are kept in separate modules where possible, so they can be
offered back upstream (earendil-works/pi#10416).

- Removed: `tsconfig.build.json` (the package is consumed from source by Bun).
- See `CHANGELOG.md` under "Plugboard fork" for each change.
