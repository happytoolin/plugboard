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

## Not done, worth trying

- A few most-used tools per server in the instructions, so agents can skip search. Not measurable
  fairly here: eval runs fill the same usage log.
- `structuredContent` on `execute` results, for clients that call Plugboard from their own code mode.
- For Datadog: an `after` hook that unwraps `<JSON_DATA>`, and a default for its required
  `telemetry` argument (`plug set "datadog__*" defaults '{"telemetry": {"intent": "agent via Plugboard"}}'`).
