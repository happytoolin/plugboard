import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { McpClient, StreamableHttpTransport } from "@plugboard/mcp";
import { alike, columnsByTable, describeNames, lookupSql, missingName, runsQueries, tablesOf } from "../src/codemode/sql-names.ts";
import { sqlOnlyReads } from "../src/policy/sql.ts";

/** Errors about a column or table that isn't there, with the names that are (src/codemode/sql-names.ts). */
describe("reading the error", () => {
	it("finds the name in Postgres and ClickHouse errors, plain or inside JSON", () => {
		expect(missingName('ERROR:  42703: column "updated_at" does not exist\nLINE 1:')).toEqual({ dialect: "postgres", kind: "column", name: "updated_at" });
		expect(missingName('{"message":"ERROR:  42703: column \\"updated_at\\" does not exist"}')).toEqual({ dialect: "postgres", kind: "column", name: "updated_at" });
		expect(missingName("column uw.organization_id does not exist")).toEqual({ dialect: "postgres", kind: "column", name: "organization_id", on: "uw" });
		expect(missingName('42P01: relation "public.users" does not exist')).toEqual({ dialect: "postgres", kind: "table", name: "users" });
		expect(missingName("Code: 47. DB::Exception: Unknown expression or function identifier `user_id` in scope (UNKNOWN_IDENTIFIER)")).toEqual({ dialect: "clickhouse", kind: "column", name: "user_id" });
		expect(missingName("Code: 60. DB::Exception: Unknown table expression identifier 'span' in scope")).toEqual({ dialect: "clickhouse", kind: "table", name: "span" });
		for (const other of ["42883: function left(uuid, integer) does not exist", "42702: column reference \"id\" is ambiguous", "permission denied for table users", "Column 'source' cannot be resolved", ""]) expect(missingName(other)).toBeUndefined();
	});

	it("takes the table from an error about a write, and never calls a table missing that isn't", () => {
		const missing = missingName('ERROR:  42703: column "mail" of relation "member" does not exist');
		expect(missing).toEqual({ dialect: "postgres", kind: "column", name: "mail", table: "member" });
		expect(describeNames(missing as never, "insert into member (mail) values ('x')", new Map([["member", ["id", "email"]]]))).toBe("There is no column mail. member has: email, id.");
		for (const other of ['constraint "c" of relation "member" does not exist', 'trigger "t" for relation "member" does not exist']) expect(missingName(other)).toBeUndefined();
	});

	it("looks names up only through tools that run a query and keep nothing", () => {
		for (const name of ["execute_sql", "run_select_query", "query_laminar_sql", "query", "runSql", "read_query", "postgres_query"]) expect([name, runsQueries({ name })]).toEqual([name, true]);
		for (const name of ["apply_migration", "run_migration", "create_view", "schedule_query", "save_query", "run_scheduled_query", "prepare_database_migration", "something_else"]) expect([name, runsQueries({ name })]).toEqual([name, false]);
		expect(runsQueries({ name: "something_else", annotations: { readOnlyHint: true } })).toBe(true);
	});

	it("finds the tables a query reads, and not the ones it defines", () => {
		expect(Object.fromEntries(tablesOf(`with recent as (select * from runs r) select u.x from public."User" u left join organization as o on o.id = u.org join recent on true where note = 'from nowhere'`))).toEqual({ runs: "runs", r: "runs", User: "User", u: "User", organization: "organization", o: "organization" });
		expect(Object.fromEntries(tablesOf("select * from a, b x where 1=1"))).toEqual({ a: "a", b: "b", x: "b" });
		expect([...tablesOf("select * from generate_series(1, 3) g -- from hidden\n/* from also_hidden */").keys()]).not.toContain("hidden");
		expect([...tablesOf("select extract(epoch from now()) from t").values()]).toContain("t");
	});

	it("asks the catalog only for plain names, with SQL that only reads", () => {
		expect(lookupSql("postgres", ["user", "x'; drop table y; --"])).toContain("t.relname in ('user')");
		for (const dialect of ["postgres", "clickhouse"] as const) for (const tables of [[], ["a", "b"]]) expect(sqlOnlyReads(lookupSql(dialect, tables))).toEqual({ reads: true });
	});

	it("puts the closest names first", () => {
		expect(alike("organization_id", "org_id")).toBeGreaterThan(alike("organization_id", "user_id"));
		const tables = new Map([["user_workspace", ["id", "user_id", "created_at", "org_id"]], ["member", ["id", "email"]]]);
		const said = describeNames({ dialect: "postgres", kind: "column", name: "organization_id", on: "w" }, "select w.organization_id from user_workspace w join member m on true", tables);
		expect(said).toBe("There is no column organization_id. user_workspace has: org_id, id, user_id, created_at.");
		expect(describeNames({ dialect: "postgres", kind: "table", name: "members" }, "select 1 from members", tables)).toBe("There is no table members. member has: email, id.");
		// Another schema's table is told apart, and found when a query names it.
		const schemas = new Map([["member", ["id"]], ["auth.users", ["id", "email"]]]);
		expect(describeNames({ dialect: "postgres", kind: "table", name: "users" }, "select 1 from users", schemas)).toBe("There is no table users. auth.users has: id, email.");
		expect(describeNames({ dialect: "postgres", kind: "column", name: "mail" }, "select mail from auth.users", schemas)).toBe("There is no column mail. auth.users has: email, id.");
		// Nothing alike: all of a few tables, and nothing for many.
		expect(describeNames({ dialect: "postgres", kind: "table", name: "pg_stat_statements" }, "", tables)).toBe("There is no table pg_stat_statements. The tables: user_workspace, member.");
		expect(describeNames({ dialect: "postgres", kind: "table", name: "pg_stat_statements" }, "", new Map(Array.from({ length: 31 }, (_, i) => [`t${i}`, ["id"]])))).toBeUndefined();
	});

	it("reads the catalog's rows from whatever a tool wraps them in", () => {
		const row = { table_name: "t", columns: "c, d → u.id" };
		for (const value of [[row], { rows: [row] }, { result: JSON.stringify([row]) }, JSON.stringify({ data: { rows: [["t", "c, d → u.id"]] } }), { result: `x\n<untrusted-data-1>\n${JSON.stringify([row])}\n</untrusted-data-1>` }]) expect([...columnsByTable(value)]).toEqual([["t", ["c", "d → u.id"]]]);
		expect([...columnsByTable({ rows: [["spans", ["trace_id", "name"]]] })]).toEqual([["spans", ["trace_id", "name"]]]);
		for (const value of ["text", null, [], { rows: [] }, [{ a: 1 }]]) expect(columnsByTable(value).size).toBe(0);
	});
});

describe("through a script", () => {
	const daemon = join(import.meta.dir, "..");
	let home: string;
	const plug = async (args: string[], script?: string) => {
		const env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), PLUG_NO_DAEMON: "1" };
		const proc = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), ...args], { cwd: daemon, env, stdout: "pipe", stderr: "pipe", stdin: script === undefined ? "ignore" : new TextEncoder().encode(script) });
		return (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
	};
	const run = (query: string) => plug(["run", "-"], `return await tools.db.execute_sql({ query: ${JSON.stringify(query)}, project: "p1" }).catch((e) => String(e).slice(0, 300));`);
	const asked = async () => (await readFile(join(home, "queries"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { query: string; project?: string });

	beforeAll(async () => {
		home = await mkdtemp(join(tmpdir(), "plug-sql-"));
		await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
		await plug(["add", "db", "--", process.execPath, join(import.meta.dir, "fixtures", "sql-server.mjs"), join(home, "queries")]);
	});
	afterAll(() => rm(home, { recursive: true, force: true }));

	it("names the real columns first, so they survive an error cut to 300 characters", async () => {
		const out = await run('select w.organization_id from user_workspace w /* 42703: column w.organization_id does not exist */');
		expect(out).toContain("There is no column organization_id. user_workspace has: org_id → organization.id,");
		// One call for the agent; the lookup is Plugboard's, with the same other arguments.
		expect(out).toContain("1 call (db__execute_sql (1 failed))");
		expect((await asked()).at(-1)).toMatchObject({ project: "p1", query: expect.stringContaining("t.relname in ('user_workspace')") });
	});

	it("names the closest table and its columns", async () => {
		expect(await run('select 1 from organizations /* 42P01: relation "organizations" does not exist */')).toContain("There is no table organizations. organization has:");
	});

	it("leaves other errors and failed lookups alone", async () => {
		const before = (await asked()).length;
		expect(await run("select 1 /* 42601: syntax error at or near x */")).not.toContain("There is no");
		expect((await asked()).length).toBe(before + 1);
		expect(await run("select a from broken /* 42703: column a does not exist */")).toContain("Failed to run sql query");
	});

	it("names the columns of the table a write was for", async () => {
		await plug(["policy", "set", "db__execute_sql", "allow"]);
		const out = await run('insert into user_workspace (organization_id) values (1) /* 42703: column "organization_id" of relation "user_workspace" does not exist */');
		expect(out).toContain("There is no column organization_id. user_workspace has: org_id → organization.id,");
		expect(out).not.toContain("There is no table");
	});

	it("sends nothing to a tool the user blocked", async () => {
		await plug(["policy", "set", "db__execute_sql", "deny"]);
		const before = (await asked()).length;
		expect(await run("select a from user_workspace /* 42703: column a does not exist */")).toContain("blocked");
		expect((await asked()).length).toBe(before);
	});

	it("never asks the user about a lookup: one question for the query, none for the names", async () => {
		await plug(["policy", "set", "db__execute_sql", "ask"]);
		const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
		const port = probe.port as number;
		probe.stop(true);
		const config = parseJsonc(await readFile(join(home, "config.jsonc"), "utf8")) as Record<string, unknown>;
		await Bun.write(join(home, "config.jsonc"), JSON.stringify({ ...config, port, approvals: { timeoutMs: 4_000 } }));
		const env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home, PLUG_NO_APP: "1" };
		const server = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), "daemon", "run"], { cwd: daemon, env, stdout: "ignore", stderr: "ignore" });
		try {
			let headers = {};
			for (let i = 0; i < 80; i++) {
				headers = { authorization: `Bearer ${(await readFile(join(home, "token"), "utf8").catch(() => "")).trim()}` };
				if (await fetch(`http://127.0.0.1:${port}/api/catalog`, { headers }).then((res) => res.ok, () => false)) break;
				await Bun.sleep(100);
			}
			const questions: string[] = [];
			const client = new McpClient({ name: "asker", version: "1", negotiation: "auto", onElicitation: async (request) => (questions.push(request.message.split("\n")[0] as string), { action: "accept" }) });
			await client.connect(new StreamableHttpTransport({ url: `http://127.0.0.1:${port}/mcp`, headers }));
			const before = (await asked()).length;
			const query = "select m.nope from user_workspace m /* 42703: column m.nope does not exist */";
			const result = await client.callTool("call", { tool: "db__execute_sql", args: { query } });
			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.content)).not.toContain("There is no column");
			expect(questions).toHaveLength(1);
			expect((await asked()).slice(before).map((sent) => sent.query)).toEqual([query]);
			await client.close();
		} finally {
			server.kill();
			await server.exited;
		}
	}, 25_000);
});
