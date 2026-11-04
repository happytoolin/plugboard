# Evals

How many tokens and turns agents spend getting real work done through Plugboard, and where they go.
Tasks are read-only and run against your real servers.

- `search-bench.ts`: search ranking. 57 queries agents write and the tools they wanted, against a
  fresh copy of the real catalog. Prints top-1, top-3, and MRR. Fast, no agents.
  `bun evals/search-bench.ts [daemon/src dir] [--verbose] [--scores]`
- `probe.ts`: what search, describe, the instructions, and the tool definitions cost in tokens.
  `PLUG_HOME=… PLUG_CONFIG=… bun evals/probe.ts [daemon/src dir]` (`SHOW=id,id` prints describes).
- `fmt.ts`: what JSON layout costs on real results.
- `run.ts`: end to end. Runs `tasks.ts` through Claude Code (`claude -p`, only Plugboard's four
  tools) or Pi (`pi -p`, code mode or direct exposure), each variant served as
  `plug mcp --standalone` from a daemon source tree. Ground truth comes from Plugboard scripts run
  just before (`--truth` refreshes it). Each run records turns, input and output tokens, cost, and
  every tool call with the tokens its result cost.
- `batch.sh`: one comparison across Claude Sonnet, Claude Haiku, and Pi:
  `evals/batch.sh /tmp/pb-eval/results/rN 2 base=/path/a/daemon/src new=/path/b/daemon/src`
- `summarize.ts`: per harness and variant (and `--tasks` per task).

To compare a change, freeze the old tree in a worktree (`git worktree add --detach /tmp/pb-eval/wt/base HEAD`,
then symlink `node_modules`, `daemon/node_modules`, and `packages/mcp/node_modules` from the main
checkout), and pass both trees to `batch.sh`.

Runs use your real config, catalog, and sign-ins (the variant runs as a standalone process with
the same state directory), so they show up in `plug log` and insights like any agent's.
