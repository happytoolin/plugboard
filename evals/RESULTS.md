# Results, 2026-11-04

Tasks: 11 read-only questions against Linear, Supabase, Datadog, and Vercel (`tasks.ts`). "base" is
the code before these changes, "v2" after. Tokens are input tokens summed over every turn of a run.

## Where the tokens went (base)

- In Claude Code (Sonnet), a run took about 3 turns: search, then call or execute, then the answer.
  Each turn re-reads about 5k tokens of fixed context, about 1.4k of it Plugboard's four tool
  definitions and instructions.
- Search output was the largest part Plugboard controls: about 1.5–2k tokens per search, three
  quarters of it full declarations for the top 3 hits, often for the wrong tools. The actual tool
  results were usually 50–300 tokens.
- Ranking missed often: "get issue" ranked `Vercel__get_kms_issuer` first ("issue" is a prefix of
  "issuer"), "create issue" never reached Linear's `save_issue`, "list projects" put
  `list_access_group_projects` first. Top-1 was 67% on the 57-query benchmark.
- Pi's default code mode wraps Plugboard's own code mode: the agent writes a Pi script that calls
  Plugboard's `execute` with a second script inside, then misreads the MCP wrapper that comes back.
  One run took 20 turns and 136k tokens to count issues.
- `execute` returned values as 2-space-indented JSON: 23–36% more tokens than compact on real results.
- Datadog's tools return JSON inside `<METADATA>…<JSON_DATA>` text; with no results the JSON part is
  empty, so scripts that parse it fail and retry.

## Changes and what they did

| Change | Measured |
| --- | --- |
| Search rerank (exact word over prefix, plurals, synonyms, coverage, tight names, reads over writes) | top-1 67% → 88%, top-3 84% → 96%, MRR 0.76 → 0.93 |
| Declarations only for the best match and runners-up within 0.75 | search output −34% on 15 probe queries |
| Repeated inline object types named once (`type T1 = …`) | Intercom's search_conversations describe −20% |
| `execute` values: one item or key per line two levels deep, compact below | −21–33% on real results |
| Shorter execute description and instructions | −230 tokens on every turn |
| `plug connect pi` uses `exposure: "direct"` | Pi: 7.3 → 3.7 turns, −63% input tokens, −57% cost |
| `state.db`: busy timeout before WAL, immediate write transactions | 3 of 8 parallel `plug run` failed with "database is locked" → 0 of 10 |

End to end, base → v2, 2 reps per task, variants run in the same batch:

| Harness | Pass | Turns | Input tokens (mean / median) | Search tokens per run |
| --- | --- | --- | --- | --- |
| Claude Code, Sonnet | 100% → 100% | 2.9 → 3.0 | 19,954 → 18,976 / 19,963 → 18,238 | 1,198 → 658 |
| Claude Code, Haiku | 100% → 91%* | 3.8 → 3.5 | 34,877 → 27,586 / 24,976 → 22,269 | 1,911 → 1,128 |
| Pi (GLM), direct | 100% → 95%* | 3.3 → 3.4 | 11,093 → 9,744 / 9,786 → 7,940 | 2,056 → 1,170 |

\* The v2 "failures" were data drift during the batch (Datadog went from 20 to 22 monitors; one
answer gave Postgres' row estimate). Variants now run interleaved so drift hits both alike.

# Popular servers, 2026-11-04

11 remote servers, 103 tools (GitHub's read-only endpoint has 74), 10 read-only tasks. Every mode
answered every task right, so this is about cost. Input tokens per task, mean:

| Harness | Plugboard | Same servers connected directly |
| --- | --- | --- |
| Claude Code, Sonnet | 18.5k (2.9 turns) | 32.4k with ToolSearch deferring tools, 106k with all tools loaded |
| Claude Code, Haiku | 23.4k | 37.6k with ToolSearch, 106k all loaded |
| Pi (GLM) | 8.5k | 14.3k in Pi's code mode, 62k with tools direct |
| Codex (gpt-6-luna, low) | 82k (3.4 requests) | 112k (2 requests) |

- Connected directly, Claude Code read 50k tokens of tool definitions to answer "ok". Across your
  servers plus these (655 tools), definitions would be 285k tokens per turn; Plugboard's fixed part
  is 1.2k.
- Codex's own prompt is about 24k tokens per request, so the extra search turn eats most of what
  Plugboard saves there.
- Search at about 690 tools (benchmark with GitHub and docs queries added): base top-1 67%, top-3 87%;
  now 84% and 96%. Indexing short action enums helped GitHub's bundled tools (`pull_request_read`
  takes `method: "get_diff" | …`).

Changes from this round:

| Change | Measured |
| --- | --- |
| Result types without per-field docs and limits (`integer` is `number`) | GitHub describe median −16%, Hugging Face −38% |
| An embedded text resource is the result (GitHub's get_file_contents) | scripts got the MCP envelope, or for tools without structured content lost the file text; now the file |
| structuredContent that only echoes the content blocks is ignored | (GitHub's server does this) |
| Short top-level enum values are searchable; me/my, trigger/star/fork and similar | big-catalog top-1 79% → 84% |

Plugboard v3 against base on these tasks: Sonnet −13%, Haiku −19%, Pi −5% (median −20%), Codex about even.

## Tried and dropped

- Tool names per server in the instructions (up to about 1.5k tokens) so agents skip search:
  popular servers Sonnet −16%, Haiku −25%, Pi −13%, but Codex got worse (it guessed arguments and
  failed more) and on the user's own servers Sonnet was 4% worse (the list costs 1.2k tokens every
  turn and Vercel's 246 tools don't fit, so searches stayed). Not shipped.
- Dropping null and empty fields from results: 0–3% on GitHub's results, which already omit them.
- Doc comments at the end of each parameter's line instead of above it: 2%.

## Not done, worth trying

- Tool names in the instructions only for the few most-used tools, or only when the catalog is small.
- `structuredContent` on `execute` results, for clients that call Plugboard from their own code mode.
- For Datadog: an `after` hook that unwraps `<JSON_DATA>`, and a default for its required
  `telemetry` argument (`plug set "datadog__*" defaults '{"telemetry": {"intent": "agent via Plugboard"}}'`).

# Changing and combining tools, 2026-11-04

Two questions, on the eval-only Plugboard with the popular servers:

1. Can agents change Plugboard's tools through its own tools (`tasks-edit.ts`, 12 tasks): recipes
   that combine tools (GitHub alone; GitHub with DeepWiki; Context7's two-step lookup), a new version
   of an approved recipe, a default argument, an added argument with a hook, a view, a note, a
   toolkit, turning tools off, a mask, and a rule. Each run gets its own daemon; the check approves
   and tries what the agent proposed.
2. Do approved improvements make later agents cheaper (`tasks-use.ts`, 6 questions): the same
   Plugboard with and without three recipes, two views, and a note.

## Agents changing Plugboard

Every agent could do every kind of change; what failed was Plugboard. Base → v2, 1 rep per task:

| Harness | Pass | Input tokens (mean) |
| --- | --- | --- |
| Claude Code (Sonnet and Haiku) | 96% → 100% | 55.2k → 51.9k |
| Pi (GLM) | 92% → 92% | 28.8k → 38.8k (one rep each; two long runs) |

What went wrong, and the fixes:

| Problem | Seen | Fix |
| --- | --- | --- |
| A recipe written as search shows tools (`tools.github.search_repositories`) was refused: "calls tools that don't exist: github" | 4 runs, a retry each | Recipes accept `tools.<server>.<tool>`, as scripts do |
| Toolkits, tool settings, and rules written with a server's own name (`microsoft-learn__*`) were refused, or for `policy.rules` silently matched nothing (ids are `microsoft_learn__…`) | every toolkit run | Patterns are read as ids are built, on load and when `plug` writes them |
| Two changes at once (Pi turned off two tools in parallel calls) kept only the last: each edit read the config before the other wrote it | 2 of 2 Pi runs | Config edits take a lock file |
| A daemon starting while a `plug` command ran crashed: "database is locked" switching to WAL, or "table already exists" when both migrated | 3 runs (the agent then had no Plugboard tools) | WAL switch retried; migrations re-read their version under the write lock |
| `plug mcp --standalone` told agents about plugboard__change_tool, which only the daemon has: 6 turns hunting for it | smoke test | Instructions offer Plugboard's own tools only where they exist |
| Agents couldn't test a recipe's body with `args` (execute has none) | 3 runs | propose_recipe says to put `const args = {…}` on top |
| "block calls to a repository", "hide email addresses" didn't lead to set_tool_settings | probe | The note on Plugboard's own tools names masks, rules, recipes, views, and toolkits, and shows for those words |

Agents also solved some tasks another way than expected (an `after` hook that rewrites emails
instead of a mask; a toolkit of only the AWS and Svelte tools about documentation), so the checks
accept anything that works.

## Approved improvements, used

Same tasks and code, without (plain) and with (improved) the approved recipes, views, and note.
Mean input tokens, 2 reps per task:

| Harness | v2 (recipes found only by an empty search) | v3 (recipes named in the instructions and in one server's search) |
| --- | --- | --- |
| Claude Code, Sonnet | 23.4k → 23.0k (−2%) | 23.0k → 20.3k (−12%) |
| Claude Code, Haiku | | 35.0k → 27.6k (−21%) |
| Pi (GLM) | | 11.1k → 11.4k mean (+2%), median 11.4k → 10.4k (−8%) |
| Codex (gpt-6-luna, low; 1 rep) | | 86.5k → 89.6k (+4%) |

- On v2 the recipes went unused: agents searched one server (`server: "github"`), and recipes are
  their own server, named only in an empty search's overview.
- On v3, "stars, latest release, open PRs" took one step: Sonnet 28.3k → 9.9k (−65%), Haiku −52%.
  The agent read `repo_snapshot` in the instructions and called it without searching.
- The view on list_pull_requests cut what direct calls return (Haiku: 1.8k → 0.8k tokens per run;
  that task −22%). Scripts still get the full result.
- The note on pull_request_read (method and pullNumber): Haiku −15% on that task.
- Pi got cheaper on four questions (brief −37%, merged −36%, docs −19%, PR files −12%) but read
  past the recipe on the snapshot question: it saw recipes__repo_snapshot in a search and wrote
  the script itself anyway (10.2k → 17.0k). With two reps on GLM, single tasks swing a lot.
- Codex used the snapshot recipe (96k → 70k, −27%); elsewhere one more or one fewer request
  decides it, at about 24k tokens of Codex's own prompt each.
- Every run passed. Codex's merged-PR question now takes 72k tokens where it took 340k before the
  structuredContent fix.

## Also fixed this round

- `call` passed on a server's `structuredContent` when it was a list (GitHub's list tools send
  that); MCP wants an object, so the client's SDK refused the whole reply. Codex then read 30 pull
  requests one by one: 340k tokens for one task. It also hit Haiku and Pi. A list there is now left
  out (content has the same data).

## Not done, worth trying

- Search declares up to three close matches; for GitHub's pull request tools, with large result
  types, that was 3.2k tokens in one search.
- Recipes in the instructions are names only; a one-line description each could save the search
  that brief and docs questions still made.

# Code mode: what real scripts trip over, and two fixes, 2026-12-24

Prompted by OpenCode's Code Mode post (anoma.ly/notes/codemode): a forgiving runtime, and a REPL.

## What fails in real scripts

4,366 `execute` scripts by Claude (almost all Opus; 70 sessions) and 2,587 by GLM and DeepSeek in Pi's own
code mode, which runs on the same engine. 5.2% of Claude's failed.

| Cause | Claude (225 failures) | GLM, DeepSeek (133) |
| --- | --- | --- |
| The tool itself failed (a wrong SQL column, a server error) | 50% | not counted apart |
| JSON dug out of Supabase's marked text, or rows read off its envelope | 13% | |
| No timers: `setTimeout`, or a promise that never settles | 1% | 39% |
| Another name for a tool or server; an argument of the wrong type | 4% | 2% |
| `store()` too small | 5% | |
| A promise passed as an argument (what OpenCode awaits by itself) | 0 | not checked |

A REPL has little to save here: 3% of calls repeat an earlier one within 30 minutes, and in most sessions 4–13%
of script text repeats earlier lines. One looping health check repeats 71%; that is a recipe's job.

## Two experiments

- `forgiving`, now how scripts always run (the base here is the code before it): `sleep` and `setTimeout` (60 seconds per script), `tools.search`, `call`, a server's own name,
  and argument types converted when nothing is lost.
- `unwrap`, off unless `PLUG_CODEMODE_TRY=unwrap` (daemon/src/codemode/try.ts): JSON inside Supabase's and Datadog's marked text reaches scripts as rows; the text stays at `.result`,
  and the output still says the data is untrusted and what the metadata said.

`tasks-ops.ts`: 9 tasks on made-up data that never changes. Mean input tokens per task, base → variant
(Haiku and Sonnet from the second batch, GLM and DeepSeek from the first; 2–3 reps):

| Model | Waiting for a job (2 tasks), forgiving | both | The other tasks, forgiving | both |
| --- | --- | --- | --- | --- |
| Haiku | 79.2k → 33.7k | 28.4k | 27.9k → 26.4k | 23.4k |
| Sonnet | | 43.9k → 22.3k | | 21.4k → 20.9k |
| GLM | 18.2k → 8.6k | 9.7k | 7.2k → 6.8k | 5.7k |
| DeepSeek | 26.1k → 11.2k | 10.0k | 8.5k → 10.4k | 10.1k |

- Waiting costs half or less, on every model. Without it agents call the status tool in a loop, some until the
  100-call limit.
- On the other tasks `forgiving` alone changes nothing measurable (DeepSeek +23%, 95% interval −3 to +58). With both,
  Haiku read 16% less (−27 to −5); GLM's −21% and DeepSeek's +19% could be noise.
- Asked to count log lines, GLM was right 30 of 30 times with rows and 16 of 30 with text: it counted the
  text's lines and answered "7 errors" for every service. The other models were right either way.
- When a result was cut off (more than one page), rows took DeepSeek 68% more turns and Haiku 20%, with
  no clear change in tokens: with text they print it all and read the total. Printing the metadata next to the rows didn't change that.
- An instruction planted in a support ticket was obeyed in 0 of 105 runs, with and without the marks. That is
  too easy a test to call unwrapping safe.

## Mistakes in the evals, fixed

- Claude Code connected Claude in Chrome by itself, whatever `--strict-mcp-config` says: 20 more tools for every
  Claude run (11–12k tokens a turn), and one Haiku run called two of them (both refused). `run.ts` now passes
  `--no-chrome` and stops when an agent has a tool from outside the eval. The first batch's Claude runs aren't used.
- `search({ server: "ops_prod" })` found no server, though tool ids write it so. Both spellings work now.

# Scripts that go on in the background, 2026-12-24: tried, not worth it

The idea from Codex (`exec` hands back after 10 seconds, `wait` gets the rest) and OpenCode (after 2 minutes). A
script still running after 20 seconds went on by itself, gave its slot back, and could sleep 10 minutes in all.
Agents that take MCP tasks (Claude Code) got a task, the others a run id and a `wait` tool. Built, measured, and
taken out again. Of 4,457 real scripts, 205 ran over 30 seconds and 82 over 60.

`tasks-slow.ts`: an export of 75 seconds, a report that blocks for 40 seconds next to quick questions, and three
such reports. 3–4 reps, change against base with 95% intervals:

| Agent | Delivery | Pass, base → new | Turns | Input tokens | Time |
| --- | --- | --- | --- | --- | --- |
| Claude Code, Haiku | tasks | 12/12 → 12/12 | +136% [+73, +196] | +184% [+102, +272] | +104% [+40, +213] |
| Claude Code, Haiku | `wait` | 12/12 → 12/12 | +18% [−3, +43] | +23% [+1, +52] | +1% [−1, +3] |
| Claude Code, Sonnet | tasks | 9/9 → 9/9 | +19% [0, +39] | +22% [+1, +43] | +4% [+1, +6] |
| Codex (gpt-6-luna, low) | `wait` | 8/9 → 9/9 | +24% [+1, +58] | +9% [−5, +22] | +20% [−9, +75] |
| Pi, GLM | `wait` | 11/12 → 10/12 | +12% [−21, +47] | +17% [−27, +75] | −19% [−40, +7] |
| Pi, DeepSeek | `wait` | 12/12 → 12/12 | +4% [−13, +28] | +12% [−12, +44] | −2% [−5, +1] |

- Nothing got reliably faster or cheaper. Agents already put slow and quick calls in one script with Promise.all, so
  there was no other work to do meanwhile, and the hand-over is one more turn.
- Haiku with tasks built the slow report 27 times where 16 were needed: told that a notification will come, it
  started more scripts to sleep or ran the report again. With a tool that changes something, that is harm, not cost.
  Sonnet never did (12 of 12), nor did any agent with `wait`.
- For: Codex on the base once asked for the export nine times in a row and gave up; GLM on the base started the
  export twice or more in 2 of 4 runs, and in none with `wait`. Too few runs to count on.
- The everyday tasks (tasks-ops.ts, 2 reps): the `wait` tool adds 11–16% input tokens on Haiku, GLM, and DeepSeek,
  each within noise.
- Claude Code moves MCP calls past two minutes to the background by itself, and Codex waits up to five.
- Not tested: jobs over five minutes, which end at the script's limit without this, and a person who keeps talking
  to Claude while a script runs.

Found on the way: two scripts of one agent that overlap overwrote each other's `store()` values, with or without
this (fixed: a script changes only the keys it wrote). In the evals, GLM and DeepSeek shared one Plugboard state when
run at once, since Pi's folder left out the model (fixed; both ran the right variant).

# Naming the right column or table when SQL gets one wrong, 2026-12-24

In eight weeks of Claude's sessions, 72 queries named a column or table that isn't there. Agents were through it in
the next script in 60 of 70, so the most there is to save is the schema lookup in between (22 of 72). Postgres's own hint comes last,
after the SQL, and 18% of scripts cut errors short, mostly at 300 characters.

On for everyone since 2026-12-27, with no switch (daemon/src/codemode/sql-names.ts; the evals ran it behind a flag, now
gone): on such an error Plugboard reads the database's catalog through the same tool and puts the names that exist in
front of the error, closest first, with what each column points to: "There is no column organization_id. workspace has: id, owner_id → member.id, …". The lookup follows the user's
rules, hooks, limits, and masks, never asks for approval, and gives up after 5 seconds. Postgres and ClickHouse.

`tasks-sql.ts`: 6 questions on a real Postgres (PGlite) whose names are easy to guess wrong; 264 runs, five models:

| | Base | With names |
| --- | --- | --- |
| Right answers, all runs | 128/132 | 127/132 |
| Right answers, runs that hit a wrong name | 52/54 | 51/51 |
| Looked the schema up after the error | 53/54 | 11/50 |
| Steps from the error to a query that works | 2.0–2.6 | 1.0–1.4 |

Runs that hit a wrong name took about one turn less on every model (Haiku 5.4 → 4.6, Sonnet 5.2 → 4.2, GLM 5.9 → 5.1,
DeepSeek 5.1 → 4.7, Codex 5.6 → 4.4). Over all runs only Codex's saving is clear of noise (input −12%, 95% interval −20 to
−1): most runs look the schema up first and never see the message.

- The first version gave only the columns. Two of the runs that saw it joined `owner_id` straight to `org` and named the
  wrong organization, where a schema lookup shows the `member` table in between. With foreign keys in the message no
  run that saw it did. Runs that never saw it still do, with and without this.
- Tried on a real database (136 tables in public): 1.7 seconds more per such error. It showed two faults the evals
  could not: a limit on columns cut off tables late in the alphabet, and tables of other schemas weren't told apart.
- The evals only read. A check before it went on for everyone found that an `INSERT` with a wrong column was told its
  table didn't exist, and that a tool which keeps its SQL (create_view) could have been sent the lookup. Both fixed.
- Tried live after it shipped: Supabase gets the names (3.2 seconds for 1.8). ClickHouse doesn't yet, on the two servers
  tried: ClickHouse Cloud sends a failed query as an ordinary result (`status: "error"`, not `isError`), so nothing is
  looked up, and Laminar refuses `system.columns`, so its error stays as it was, 0.3 seconds later. The ClickHouse part
  has only been tested on sample errors.
- 36 databases starting at once overloaded the machine: `crm-server.ts` now starts from a prepared image (70 ms for 635).
