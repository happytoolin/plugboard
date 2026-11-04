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
- `summarize.ts`: per harness and variant (`--tasks` per task, `--rescore=own|popular` grades saved
  answers again with the current checks).
- `native-cost.ts`: what each server's tool list costs when connected directly, next to Plugboard's
  fixed cost and its describe.

## Popular servers

`tasks-popular.ts` runs against an eval-only Plugboard with popular remote servers (GitHub's
read-only endpoint, Context7, DeepWiki, Microsoft Learn, Cloudflare docs, AWS knowledge, Hugging
Face, Exa, Svelte, Astro, GitMCP): `popular.config.jsonc`, state in `/tmp/pb-eval/iso/home`, its
own keychain item. GitHub uses your `gh` login (`${cmd:gh auth token}`); nothing is stored.

```sh
PLUG_HOME=/tmp/pb-eval/iso/home PLUG_CONFIG=evals/popular.config.jsonc PLUG_KEYCHAIN_SERVICE=dev.plugboard.eval plug refresh
bun evals/run.ts --taskset popular --truth
evals/batch-popular.sh /tmp/pb-eval/results/pN 2 base=/path/a/daemon/src new=/path/b/daemon/src
bun evals/search-bench.ts --big   # ranking over your catalog plus these, about 690 tools
```

Variants named `native-*` connect the agent to the same servers directly (`popular.native.json`,
the token from `gh auth token` in the environment): `native-all` loads every tool, `native-search`
lets Claude Code's ToolSearch defer them, `native-codemode` and `native-direct` are Pi's exposures.
`--harness codex` runs Codex (`codex exec`) with its own servers, apps, plugins, and web search off
for the run (its config and login are left alone); the model is `gpt-6-luna` at low effort.

To compare a change, freeze the old tree in a worktree (`git worktree add --detach /tmp/pb-eval/wt/base HEAD`,
then symlink `node_modules`, `daemon/node_modules`, and `packages/mcp/node_modules` from the main
checkout), and pass both trees to `batch.sh`.

Runs use your real config, catalog, and sign-ins (the variant runs as a standalone process with
the same state directory), so they show up in `plug log` and insights like any agent's.
