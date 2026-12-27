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

## Code mode experiments

`tasks-ops.ts` runs against `fixtures/ops-server.ts`: made-up data that never changes, and tools with the habits that
trip real scripts. A variant written `name=src@dir#a,b` turns on those experiments (daemon/src/codemode/try.ts).

```sh
bun evals/setup-ops.ts /tmp/pb-eval/ops base unwrap#unwrap
bun evals/run.ts --taskset ops --harness claude --model haiku --reps 3 --out /tmp/pb-eval/results/oN/haiku \
  --variant base=SRC@/tmp/pb-eval/ops/base --variant unwrap=SRC@/tmp/pb-eval/ops/unwrap#unwrap
bun evals/compare.ts /tmp/pb-eval/results/oN --tasks   # change against base with 95% intervals
```

Don't edit SRC while a batch runs: each run starts from it.

`tasks-sql.ts` (`--taskset sql`, states from `setup-ops.ts --crm`) asks questions of a real Postgres with made-up data
(`fixtures/crm-server.ts`); `sql-errors.ts` counts wrong names and what they cost.

`tasks-slow.ts` (`--taskset slow`) is the same server with work that takes a minute; `starts.ts` counts how often agents
started it. Claude Code runs as an open session, as at a terminal, so tasks in the background can report back.

## Agents changing Plugboard

`tasks-edit.ts` asks agents to change Plugboard itself: recipes that combine tools (on one server
and across servers), changing an approved recipe, default arguments, an added argument with a hook,
a view, a note, a toolkit, turning tools off, a mask, and a rule. `edit.ts` gives each run its own
daemon over a copy of the eval-only Plugboard (Plugboard's own tools exist only in the daemon),
approves what the agent asks for as the user would (through the daemon's API: `plug approve` wants a
terminal), then checks the config and proposals it left: proposals are approved and tried (a recipe
must return the right numbers, a hook must map its argument).

```sh
evals/batch-edit.sh /tmp/pb-eval/results/eN 1 base=/path/a/daemon/src new=/path/b/daemon/src
bun evals/probe-manage.ts [daemon/src]   # what finding and reading Plugboard's own tools costs
```

`tasks-use.ts` asks questions that approved improvements answer more cheaply: recipes
(`repo_snapshot` on GitHub, `repo_brief` across GitHub and DeepWiki, `library_docs` on Context7),
views on two large GitHub results, and a note on a tool agents call wrong. `setup-use.ts` builds two
eval-only Plugboards, `plain` and `improved` (with those approved), in `/tmp/pb-eval/iso/variants`:

```sh
bun evals/setup-use.ts
bun evals/run.ts --taskset use --harness claude --variant plain=SRC@/tmp/pb-eval/iso/variants/plain --variant improved=SRC@/tmp/pb-eval/iso/variants/improved
```

A variant written `name=src@dir` serves the Plugboard in `dir` (its `config.jsonc`,
`improvements.json`, and `home`).

To compare a change, freeze the old tree in a worktree (`git worktree add --detach /tmp/pb-eval/wt/base HEAD`,
then symlink `node_modules`, `daemon/node_modules`, and `packages/mcp/node_modules` from the main
checkout), and pass both trees to `batch.sh`.

Runs use your real config, catalog, and sign-ins (the variant runs as a standalone process with
the same state directory), so they show up in `plug log` and insights like any agent's.
