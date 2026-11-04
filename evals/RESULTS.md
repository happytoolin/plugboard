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
