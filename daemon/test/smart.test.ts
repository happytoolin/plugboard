import { describe, expect, it } from "bun:test";
import type { CatalogTool } from "../src/catalog/types.ts";
import type { PlugConfig } from "../src/config/types.ts";
import { ApprovalBroker } from "../src/policy/approvals.ts";
import type { ApprovalOutcome, Decision } from "../src/policy/policy.ts";
import { ApprovalHistory, canLearn, Grants, oncePerRun, smartDecision } from "../src/policy/smart.ts";
import { sqlOnlyReads } from "../src/policy/sql.ts";
import { approvalForm, chosenAnswer } from "../src/server/mcp.ts";
import { openStateDb } from "../src/state/db.ts";

const tool = (id: string, extra: Partial<CatalogTool> = {}): CatalogTool => ({
	server: id.split("__")[0] as string,
	name: id.split("__")[1] as string,
	id,
	inputSchema: { type: "object" },
	hash: "h",
	...extra,
});

const sqlTool = tool("supabase__execute_sql", { description: "Run SQL against Postgres", inputSchema: { type: "object", properties: { query: { type: "string" }, project_id: { type: "string" } } } });
const readOnly: Decision = { level: "ask", reason: "supabase is read-only", kind: "read-only" };
const config = (rules: Record<string, "allow" | "ask" | "deny"> = {}) => ({ policy: { default: "auto", rules } }) as unknown as PlugConfig;

describe("sqlOnlyReads", () => {
	const reads = [
		"select * from users where id = 1",
		"SELECT count(*), date_trunc('day', created_at) FROM orders GROUP BY 2 ORDER BY 2 DESC LIMIT 10;",
		"with recent as (select * from events where ts > now() - interval '1 day') select coalesce(name, 'x') from recent",
		"select o.update, t.delete from t join o on o.id = t.id",
		"select 'insert into x' as note -- delete everything\n",
		"/* drop */ select 1; select 2",
		"SELECT countIf(status = 500), toStartOfHour(ts) FROM logs GROUP BY 2",
		"explain select * from t",
		"show tables",
		"select pg_catalog.lower(name) from t",
		"select case when a then 1 else 2 end, start, comment from t fetch first 5 rows only",
		"select jsonb_build_object('a', 1)::text from t where x in (select y from z)",
	];
	for (const sql of reads) it(`reads: ${sql.slice(0, 60)}`, () => expect(sqlOnlyReads(sql)).toEqual({ reads: true }));

	const writes = [
		"delete from users",
		"update users set admin = true",
		"insert into t values (1)",
		"with gone as (delete from t returning *) select * from gone",
		"select * into backup from users",
		"select * from t for update",
		"select * from t for share",
		"explain analyze delete from t",
		"explain (analyze) select 1",
		"select 1; drop table users",
		"set role admin",
		"copy (select 1) to program 'rm -rf /'",
		"select pg_terminate_backend(123)",
		"select nextval('seq')",
		"select my_schema.cleanup()",
		'select "evil"()',
		"select 'a\\'; delete from t; --'",
		"select $$ x $$",
		"select 1 /* /* */ delete from t */",
		"select 1 /*! delete from t */",
		"call do_things()",
		"",
		"select 'unclosed",
		"select * from dblink('x', 'delete from t')",
	];
	for (const sql of writes) it(`asks: ${sql.slice(0, 60) || "(empty)"}`, () => expect(sqlOnlyReads(sql).reads).toBe(false));
});

describe("smartDecision", () => {
	it("lets SQL that only reads run on a read-only server, and asks for the rest", () => {
		expect(smartDecision(sqlTool, { query: "select 1" }, readOnly)).toMatchObject({ level: "allow", kind: "read-sql" });
		expect(smartDecision(sqlTool, { query: "delete from t" }, readOnly)).toBe(readOnly);
		expect(smartDecision(sqlTool, {}, readOnly)).toBe(readOnly);
	});

	it("lets a tool named like a read run on a read-only server, unless something flags it", () => {
		expect(smartDecision(tool("render__list_workspaces"), {}, readOnly)).toMatchObject({ level: "allow", kind: "read-name" });
		expect(smartDecision(tool("render__get_service"), {}, readOnly)).toMatchObject({ level: "allow" });
		expect(smartDecision(tool("render__update_env"), {}, readOnly)).toBe(readOnly);
		expect(smartDecision(tool("render__get_secret_value"), {}, readOnly)).toBe(readOnly);
		expect(smartDecision(tool("render__list_things", { annotations: { destructiveHint: true } }), {}, readOnly)).toBe(readOnly);
		// Labeled "changes data", but idempotent and non-destructive (Render's list_workspaces): a read.
		const safe = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
		expect(smartDecision(tool("render__list_workspaces", { annotations: safe }), {}, readOnly)).toMatchObject({ level: "allow" });
		expect(smartDecision(tool("render__list_workspaces", { annotations: { ...safe, idempotentHint: false } }), {}, readOnly)).toBe(readOnly);
	});

	it("never changes the user's own rules or default", () => {
		for (const kind of ["rule", "default"] as const) {
			const base: Decision = { level: "ask", reason: "theirs", kind };
			expect(smartDecision(sqlTool, { query: "select 1" }, base)).toBe(base);
			expect(smartDecision(tool("render__list_workspaces"), {}, base)).toBe(base);
		}
		const deny: Decision = { level: "deny", reason: "theirs", kind: "rule" };
		expect(smartDecision(sqlTool, { query: "select 1" }, deny)).toBe(deny);
	});
});

describe("canLearn", () => {
	it("learns from patterns, the default, and unclear tools on read-only servers, never from risky ones", () => {
		expect(canLearn(config(), tool("linear__save_issue"), { level: "ask", reason: "", kind: "default" })).toBe(true);
		expect(canLearn(config({ "linear__*": "ask" }), tool("linear__save_issue"), { level: "ask", reason: "", kind: "rule" })).toBe(true);
		expect(canLearn(config({ linear__save_issue: "ask" }), tool("linear__save_issue"), { level: "ask", reason: "", kind: "rule" })).toBe(false);
		expect(canLearn(config(), tool("render__logs"), readOnly)).toBe(true);
		expect(canLearn(config(), tool("render__update_env"), readOnly)).toBe(false);
		expect(canLearn(config(), tool("vercel__delete_project", { annotations: { destructiveHint: true } }), { level: "ask", reason: "", kind: "destructive" })).toBe(false);
		expect(canLearn(config(), sqlTool, readOnly)).toBe(false);
		expect(canLearn(config(), tool("x__get_api_key"), { level: "ask", reason: "", kind: "default" })).toBe(false);
		expect(canLearn(config(), tool("plugboard__add_server"), { level: "ask", reason: "", kind: "manage" })).toBe(false);
	});
});

describe("history and grants", () => {
	it("counts approvals in a row, reset by a denial", () => {
		const history = new ApprovalHistory(openStateDb(":memory:"));
		history.record("a__b", "codex", "once", 1);
		history.record("a__b", "codex", "deny", 2);
		history.record("a__b", "codex", "once", 3);
		history.record("a__b", "codex", "session", 4);
		expect(history.streak("a__b", 5)).toBe(2);
		expect(history.streak("other__tool", 5)).toBe(0);
	});

	it("keeps a grant for one agent and tool until it expires or is stopped, across a restart", () => {
		const db = openStateDb(":memory:");
		new Grants(db).grant("codex", "a__b", 1000, 0);
		new Grants(db).grant("codex", "c__d", 5000, 0);
		const grants = new Grants(db);
		expect(grants.has("codex", "a__b", 999)).toBe(true);
		expect(grants.has("claude-code", "a__b", 10)).toBe(false);
		expect(grants.has("codex", "a__b", 1000)).toBe(false);
		expect(grants.list(1000)).toEqual([{ client: "codex", toolId: "c__d", until: 5000 }]);
		expect(grants.revoke("codex", "c__d")).toBe(true);
		expect(grants.revoke("codex", "c__d")).toBe(false);
		expect(grants.has("codex", "c__d", 10)).toBe(false);
	});

	it("remembers learned tools until the user keeps or undoes them", () => {
		const history = new ApprovalHistory(openStateDb(":memory:"));
		history.learned({ toolId: "a__b", server: "a", client: "codex", at: 1 });
		history.learned({ toolId: "c__d", server: "c", client: "codex", at: 2 });
		expect(history.learnedRules().map((rule) => rule.toolId)).toEqual(["c__d", "a__b"]);
		expect(history.settleLearned("a__b")).toBe(true);
		expect(history.settleLearned("a__b")).toBe(false);
		expect(history.learnedRules().map((rule) => rule.toolId)).toEqual(["c__d"]);
	});
});

describe("broker with learning", () => {
	function setup() {
		const always: string[] = [];
		const learned: string[] = [];
		const db = openStateDb(":memory:");
		const undone = new Set<string>();
		const b = new ApprovalBroker({
			timeoutMs: () => 60_000,
			allowAlways: async (id) => void always.push(id),
			history: new ApprovalHistory(db),
			grants: new Grants(db),
			stillAllowed: (id) => !undone.has(id),
			canLearn: (t, d) => canLearn(config(), t, d),
			onLearned: (approval) => void learned.push(approval.toolId),
		});
		return { b, always, learned, undone };
	}
	const decision: Decision = { level: "ask", reason: "default policy", kind: "default" };

	it("allows a tool for good after the third approval in a row, and says so along the way", async () => {
		const { b, always, learned } = setup();
		for (let round = 1; round <= 3; round++) {
			const pending = b.request(tool("linear__save_issue"), {}, decision, { client: "codex" });
			const [approval] = b.list();
			expect(approval?.streak).toBe(round - 1);
			if (round === 3) expect(approval?.why).toContain("once more");
			await b.answer(approval?.id as string, "once", "app");
			expect((await pending).approved).toBe(true);
		}
		expect(always).toEqual(["linear__save_issue"]);
		expect(learned).toEqual(["linear__save_issue"]);
	});

	it("shows a learned tool to the app until its rule changes", async () => {
		const { b, undone } = setup();
		for (let round = 1; round <= 3; round++) {
			const pending = b.request(tool("linear__save_issue"), {}, decision, { client: "codex" });
			await b.answer(b.list()[0]?.id as string, "once", "app");
			await pending;
		}
		expect(b.snapshot().learned).toMatchObject([{ toolId: "linear__save_issue", server: "linear", client: "codex" }]);
		undone.add("linear__save_issue");
		expect(b.snapshot().learned).toEqual([]);
	});

	it("never learns a destructive tool, but tells the user about Always allow", async () => {
		const { b, always } = setup();
		const destructive = tool("vercel__delete_project", { annotations: { destructiveHint: true } });
		const kind: Decision = { level: "ask", reason: "destructive", kind: "destructive" };
		for (let round = 0; round < 4; round++) {
			const pending = b.request(destructive, {}, kind, { client: "codex" });
			await b.answer(b.list()[0]?.id as string, "once", "app");
			await pending;
		}
		void b.request(destructive, {}, kind, { client: "codex" });
		expect(b.list()[0]?.why).toContain("Always allow");
		expect(always).toEqual([]);
	});

	it("answers from an 8-hour grant without asking, for that agent only", async () => {
		const { b } = setup();
		const pending = b.request(tool("render__logs"), {}, readOnly, { client: "codex" });
		await b.answer(b.list()[0]?.id as string, "session", "agent");
		expect(await pending).toMatchObject({ approved: true, detail: "allowed for 8 hours in the agent's window" });
		expect(await b.request(tool("render__logs"), {}, readOnly, { client: "codex" })).toMatchObject({ approved: true, channel: "grant" });
		void b.request(tool("render__logs"), {}, readOnly, { client: "claude-code" });
		expect(b.list()).toHaveLength(1);
		expect(b.snapshot().grants).toMatchObject([{ client: "codex", toolId: "render__logs" }]);
	});

	it("runs Plugboard's own changes once, whatever the answer", async () => {
		const { b, always } = setup();
		const manage: Decision = { level: "ask", reason: "adds a server", kind: "manage" };
		const pending = b.request(tool("plugboard__add_server"), {}, manage, { client: "codex" });
		await b.answer(b.list()[0]?.id as string, "session", "app");
		expect((await pending).approved).toBe(true);
		void b.request(tool("plugboard__add_server"), {}, manage, { client: "codex" });
		expect(b.list()).toHaveLength(1);
		expect(always).toEqual([]);
	});
});

describe("oncePerRun", () => {
	it("asks once for parallel and later calls to the same tool in one script", async () => {
		let asked = 0;
		const approve = oncePerRun(async () => {
			asked++;
			await Bun.sleep(5);
			return { approved: true, detail: "approved in the Plugboard app", channel: "app" } satisfies ApprovalOutcome;
		});
		const t = tool("linear__save_issue");
		const outcomes = await Promise.all([approve(t, {}, readOnly), approve(t, {}, readOnly), approve(t, {}, readOnly)]);
		expect(outcomes.every((o) => o.approved)).toBe(true);
		expect((await approve(t, {}, readOnly)).detail).toContain("earlier in this script");
		expect(asked).toBe(1);
	});

	it("still asks for each call to a destructive tool", async () => {
		let asked = 0;
		const approve = oncePerRun(async () => (asked++, { approved: true, detail: "ok", channel: "app" }));
		const t = tool("vercel__delete_project", { annotations: { destructiveHint: true } });
		await approve(t, {}, readOnly);
		await approve(t, {}, readOnly);
		expect(asked).toBe(2);
	});
});

describe("approval form in the agent's window", () => {
	it("offers how long to allow, and reads the choice", () => {
		const form = approvalForm({ id: "1", toolId: "a__b", server: "a", tool: "b", client: "codex", why: "", reason: "", args: "{}", destructive: false, permanent: true, learnable: false, streak: 0, createdAt: 0, expiresAt: 0 });
		expect((form.requestedSchema as { properties: { allow: { enum: string[] } } }).properties.allow.enum).toEqual(["Just this once", "For 8 hours", "Always"]);
		expect(chosenAnswer({ allow: "For 8 hours" })).toBe("session");
		expect(chosenAnswer({ allow: "Always" })).toBe("always");
		expect(chosenAnswer({ allow: "constructor" })).toBe("once");
		expect(chosenAnswer(undefined)).toBe("once");
		const own = approvalForm({ id: "1", toolId: "plugboard__x", server: "plugboard", tool: "x", client: "codex", why: "", reason: "", args: "{}", destructive: false, permanent: false, learnable: false, streak: 0, createdAt: 0, expiresAt: 0 });
		expect(own.requestedSchema).toEqual({ type: "object", properties: {} });
	});
});
