import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@plugboard/mcp";
import { Catalog } from "../src/catalog/catalog.ts";
import { ExecutionLog, type ExecutionRecord } from "../src/codemode/log.ts";
import { jsonOverview } from "../src/codemode/overview.ts";
import { RepeatGuard } from "../src/codemode/repeat-guard.ts";
import { CodeRunner } from "../src/codemode/runner.ts";
import { ShapeStore } from "../src/codemode/shape.ts";
import { validateConfig } from "../src/config/validate.ts";
import { project, validPath } from "../src/improve/fields.ts";
import { computeInsights, effectOf, normalizeError, renderInsights } from "../src/improve/insights.ts";
import { Improvements, toolsUsed } from "../src/improve/store.ts";
import { UsageStore } from "../src/improve/usage.ts";
import { BUILTIN_SERVER, BUILTIN_TOOLS, Builtin } from "../src/manage/builtin.ts";
import { openStateDb } from "../src/state/db.ts";
import type { UpstreamPool } from "../src/upstream/pool.ts";

/** Insights, proposals, and what agents see once the user approves them; and results too large for a model. */
let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "plug-improve-"));
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

const ISSUES = Array.from({ length: 300 }, (_, i) => ({ id: `ISS-${i}`, title: `Issue ${i}`, body: "x".repeat(400), state: { name: i % 2 ? "Done" : "Todo", color: "#fff" } }));

type Handler = (args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

/** A runner over a fake server "t" whose tools answer from `handlers`, with its own state and improvements file. */
function setup(handlers: Record<string, Handler>, config: Record<string, unknown> = {}) {
	const db = openStateDb(":memory:");
	const catalog = new Catalog(db);
	catalog.replaceServerTools(
		"t",
		Object.keys(handlers).map((name) => ({ name, description: `The ${name} tool.`, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })),
		{ fetchedAt: Date.now() },
	);
	const sent: { name: string; args: Record<string, unknown> }[] = [];
	const pool = {
		get: () => ({
			callTool: async (name: string, args: Record<string, unknown>) => {
				sent.push({ name, args });
				return (handlers[name] as Handler)(args);
			},
		}),
	} as unknown as UpstreamPool;
	const { config: valid } = validateConfig({ servers: { t: { command: "x" } }, ...config });
	const improvements = new Improvements(join(dir, `improvements-${Math.random().toString(36).slice(2)}.json`));
	const usage = new UsageStore(db);
	const log = new ExecutionLog(db);
	const runner = new CodeRunner({ catalog, pool, config: () => valid, log, shapes: new ShapeStore(db), improvements, usage });
	const lookup = { exists: (id: string) => catalog.get(id) !== undefined, hash: (id: string) => catalog.get(id)?.hash };
	return { runner, catalog, config: valid, improvements, usage, log, sent, lookup, tool: (id: string) => catalog.get(id) as NonNullable<ReturnType<Catalog["get"]>> };
}

const textOf = (result: CallToolResult) => result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

describe("results too large for the model", () => {
	it("sends an overview of a large JSON result: shape, list sizes, a sample, and how to read the rest", () => {
		const text = jsonOverview({ issues: ISSUES, pageInfo: { endCursor: "abc" } }, 200_000, "r_123", 4_000);
		expect(text.length).toBeLessThanOrEqual(4_000);
		expect(text).toContain("about 50,000 tokens");
		expect(text).toContain("Lists: issues: 300 items");
		expect(text).toContain("Shape: { issues: { id: string; title: string; body: string; state: { name: string; color: string } }[]; pageInfo: { endCursor: string } }");
		expect(text).toContain('"ISS-0"');
		// The example uses the result's real field names.
		expect(text).toContain("input.issues.slice(0, 20).map((x) => ({ id: x.id, title: x.title }))");
	});

	it("cuts a direct call's large result to an overview, and keeps it for a script to read", async () => {
		const { runner, tool, log } = setup({ list_issues: () => json({ issues: ISSUES }) });
		const result = await runner.callForAgent(tool("t__list_issues"), {}, { client: "agent" });
		const text = textOf(result);
		expect(text.length).toBeLessThan(41_000);
		expect(text).toContain("too large to show in full");
		expect(result.structuredContent).toBeUndefined();
		const ref = /as (r_[0-9a-f]+)/.exec(text)?.[1] as string;
		const read = await runner.execute('return input.issues.filter((i) => i.state.name === "Done").length', { client: "agent", inputRef: ref });
		expect(read.text).toContain("150");
		const loaded = await runner.execute(`const all = await loadRef("${ref}"); return all.issues.length`, { client: "agent" });
		expect(loaded.text).toContain("300");
		const [, , call] = log.recent(3);
		expect(call).toMatchObject({ kind: "call", cut: true });
		expect(call?.calls[0]?.bytes).toBeGreaterThan(100_000);
	});

	it("passes small results through unchanged", async () => {
		const { runner, tool } = setup({ get_issue: () => ({ ...json({ id: "ISS-1" }), structuredContent: { id: "ISS-1" } }) });
		const result = await runner.callForAgent(tool("t__get_issue"), { id: "ISS-1" }, { client: "agent" });
		expect(result.structuredContent).toEqual({ id: "ISS-1" });
		expect(textOf(result)).toBe('{"id":"ISS-1"}');
	});
});

describe("field paths", () => {
	it("keeps only the fields of a view, through lists", () => {
		const value = { issues: [{ id: 1, title: "a", body: "b", state: { name: "Done", color: "x" } }], pageInfo: { endCursor: "c", total: 1 } };
		expect(project(value, ["issues[].id", "issues[].state.name", "pageInfo.endCursor", "missing.field"])).toEqual({ issues: [{ id: 1, state: { name: "Done" } }], pageInfo: { endCursor: "c" } });
		expect(project([{ a: 1, b: 2 }], ["[].a"])).toEqual([{ a: 1 }]);
		expect(validPath("issues[].state.name")).toBe(true);
		expect(validPath("a..b")).toBe(false);
	});
});

describe("repeated failures", () => {
	it("holds the same failing call after three failures, and lets other arguments through", () => {
		let now = 0;
		const guard = new RepeatGuard(3, 600_000, 120_000, () => now);
		for (let i = 0; i < 3; i++) guard.failed("t__get", { id: 1 }, "not found");
		expect(guard.check("t__get", { id: 1 })).toContain("failed 3 times in a row with these same arguments");
		// Key order does not make a different call.
		expect(guard.check("t__get", { id: 1, ...{} })).toBeDefined();
		expect(guard.check("t__get", { id: 2 })).toBeUndefined();
		now = 121_000;
		expect(guard.check("t__get", { id: 1 })).toBeUndefined();
		guard.failed("t__get", { id: 1 }, "not found");
		expect(guard.check("t__get", { id: 1 })).toBeDefined();
		guard.succeeded("t__get", { id: 1 });
		expect(guard.check("t__get", { id: 1 })).toBeUndefined();
	});

	it("stops sending a call that keeps failing, in scripts and direct calls alike", async () => {
		const { runner, sent, tool } = setup({ get: () => ({ content: [{ type: "text", text: "Entity not found" }], isError: true }) });
		const outcome = await runner.execute(
			`const out = [];
			for (let i = 0; i < 5; i++) { try { await tools.t__get({ id: "X" }); } catch (e) { out.push(e.message.slice(0, 30)); } }
			return out;`,
			{ client: "agent" },
		);
		expect(sent).toHaveLength(3);
		expect(outcome.text).toContain("Not sent: t__get failed 3");
		await runner.callForAgent(tool("t__get"), { id: "Y" }, { client: "agent" });
		expect(sent).toHaveLength(4);
	});
});

describe("field tracking", () => {
	it("records the fields a script reads, not the ones it skips", async () => {
		const { runner, usage } = setup({ list_issues: () => json({ issues: ISSUES.slice(0, 5) }) });
		await runner.execute('const r = await tools.t__list_issues({}); return r.issues.filter((i) => i.state.name === "Done").map((i) => i.title)', { client: "agent" });
		const paths = usage.fields("t__list_issues").map((f) => f.path);
		expect(paths.sort()).toEqual(["issues[].state.name", "issues[].title"]);
	});

	it("counts a value returned whole as every field read", async () => {
		const { runner, usage } = setup({ get: () => json({ a: 1, b: { c: 2 } }) });
		await runner.execute("return await tools.t__get({})", { client: "agent" });
		expect(usage.fields("t__get").map((f) => f.path).sort()).toEqual(["a", "b.c"]);
	});

	it("leaves scripts working as before: errors, line numbers, exit, Promise.all, unknown tools", async () => {
		const { runner } = setup({ get: () => json({ n: 1 }) });
		const failed = await runner.execute('const a = 1;\n\nthrow new Error("boom")', { client: "agent" });
		expect(failed.ok).toBe(false);
		expect(failed.text).toContain("boom");
		expect(failed.text).toContain(":3");
		expect((await runner.execute('text("hi"); exit(); text("never")', { client: "agent" })).text).not.toContain("never");
		const both = await runner.execute("const [x, y] = await Promise.all([tools.t__get({}), tools.t__get({})]); return x.n + y.n + ('t__get' in tools ? 10 : 0)", { client: "agent" });
		expect(both.text).toContain("12");
		const unknown = await runner.execute("await tools.t__gte({})", { client: "agent" });
		expect(unknown.text).toContain("tools.t__gte does not exist. Available: t__get.");
		// Only the script's own frames, at the line and column it had before wrapping (pi-codemode's own 28-character prefix included).
		expect(unknown.text).toContain("(codemode.js:1:35)");
		expect(unknown.text).not.toContain("at get (");
		const shadow = await runner.execute("const recipes = 5; const tools2 = tools; return recipes", { client: "agent" });
		expect(shadow.ok).toBe(true);
	});
});

describe("notes", () => {
	it("shows a note only once the user approves it: in describe, search, and the failed call", async () => {
		const { runner, improvements, lookup, tool } = setup({ get_project: () => ({ content: [{ type: "text", text: "Project not found" }], isError: true }) });
		const note = await improvements.propose({ kind: "note", tool: "t__get_project", text: "project takes the slug, not the id", reason: "3 of 3 calls failed with an id" }, "agent", lookup);
		expect(note.status).toBe("pending");
		expect(runner.describe(["t__get_project"])).not.toContain("takes the slug");
		await improvements.approve(note.id, lookup);
		expect(runner.describe(["t__get_project"])).toContain("project takes the slug, not the id");
		expect(await runner.search("get project", { client: "agent" })).toContain("takes the slug");
		const failed = await runner.callForAgent(tool("t__get_project"), { project: "123" }, { client: "agent" });
		expect(textOf(failed)).toContain("Notes on t__get_project (from agents, approved by the user):\n- project takes the slug");
		await expect(improvements.propose({ kind: "note", tool: "t__nope", text: "x" }, "agent", lookup)).rejects.toThrow('No tool "t__nope"');
	});
});

describe("recipes", () => {
	const handlers = {
		list_issues: (args: Record<string, unknown>) => json(ISSUES.slice(0, 3).map((issue) => ({ ...issue, team: args.team }))),
		list_alerts: () => json([{ issue: "ISS-1", level: "high" }]),
	};
	const code = `const [issues, alerts] = await Promise.all([tools.t__list_issues({ team: args.team }), tools.t__list_alerts({})]);
return issues.map((i) => ({ id: i.id, team: i.team, alert: alerts.find((a) => a.issue === i.id)?.level ?? null }));`;

	it("checks a proposal: it must parse and call tools that exist", async () => {
		const { improvements, lookup } = setup(handlers);
		await expect(improvements.propose({ kind: "recipe", name: "x", description: "d", code: "await tools.t__missing({})" }, "agent", lookup)).rejects.toThrow("don't exist: t__missing");
		await expect(improvements.propose({ kind: "recipe", name: "x", description: "d", code: "}; await tools.t__list_alerts({}); {" }, "agent", lookup)).rejects.toThrow("does not parse");
		await expect(improvements.propose({ kind: "recipe", name: "Bad-Name", description: "d", code: "await tools.t__list_alerts({})" }, "agent", lookup)).rejects.toThrow("name must be");
		expect(toolsUsed('tools.a__b(); tools["c__d"]({}); recipes.e(1)')).toEqual(["a__b", "c__d", "recipes__e"]);
		// By server, as search declares them: tools.github.get_me() is github__get_me.
		expect(toolsUsed('tools.github.get_me(); tools["microsoft_learn"].docs_search({}); tools.x["y"](); tools.a__b.then')).toEqual(["a__b", "github__get_me", "microsoft_learn__docs_search", "x__y"]);
	});

	it("runs an approved recipe in scripts and as a call, with its calls checked like any script's", async () => {
		const { runner, catalog, config, improvements, lookup, sent, tool } = setup(handlers);
		const recipe = await improvements.propose(
			{ kind: "recipe", name: "issues_with_alerts", description: "A team's issues with their alert level.", params: { type: "object", properties: { team: { type: "string" } }, required: ["team"] }, code },
			"agent",
			lookup,
		);
		expect(await runner.search("issues alerts", { client: "agent" })).not.toContain("recipes__issues_with_alerts");
		await improvements.approve(recipe.id, lookup);
		const found = await runner.search("issues alerts", { client: "agent" });
		expect(found).toContain("recipes__issues_with_alerts(team) [recipe]");
		// A search within one server finds the recipes that call its tools too.
		expect(await runner.search("issues alerts", { client: "agent", server: "t" })).toContain("recipes__issues_with_alerts(team) [recipe]");
		const { serverInstructions } = await import("../src/server/mcp.ts");
		expect(serverInstructions(config, catalog, false)).toContain("- recipes (1 tools): saved scripts the user approved, each calling several tools in one step: issues_with_alerts");
		expect(runner.describe(["recipes__issues_with_alerts"])).toContain("await recipes.issues_with_alerts(args)");

		const inScript = await runner.execute('const rows = await recipes.issues_with_alerts({ team: "ENG" }); return rows.length', { client: "agent" });
		expect(inScript.text).toContain("3");
		expect(inScript.text).toContain("2 calls");
		const viaTools = await runner.execute('return (await tools.recipes__issues_with_alerts({ team: "OPS" }))[1]', { client: "agent" });
		expect(viaTools.text).toContain('"alert": "high"');
		expect(viaTools.text).toContain('"team": "OPS"');
		const called = await runner.callForAgent(tool("recipes__issues_with_alerts"), { team: "QA" }, { client: "agent" });
		expect(called.isError).toBeUndefined();
		expect(textOf(called)).toContain('"team": "QA"');
		expect(sent.filter((call) => call.name === "list_issues")).toHaveLength(3);
	});

	it("changes an approved recipe by proposing it again under its name, and removes one on approval", async () => {
		const { runner, improvements, lookup } = setup(handlers);
		const first = await improvements.approve((await improvements.propose({ kind: "recipe", name: "alerts", description: "Alerts.", code: "return await tools.t__list_alerts({})" }, "agent", lookup)).id, lookup);
		// An agent reads the current code to change it.
		expect(runner.describe(["recipes__alerts"])).toContain("//   return await tools.t__list_alerts({})");
		await expect(improvements.propose({ kind: "recipe", name: "alerts", description: "Alerts.", code: "return await tools.t__list_alerts({})" }, "agent", lookup)).rejects.toThrow("already exactly this");
		const edit = await improvements.propose({ kind: "recipe", name: "alerts", description: "High alerts only.", code: "return (await tools.t__list_alerts({})).filter((a) => a.level === 'high')" }, "agent", lookup);
		expect(edit).toMatchObject({ replaces: first.id, status: "pending" });
		// Until the user approves, agents keep the old version.
		expect(runner.describe(["recipes__alerts"])).not.toContain("filter");
		await improvements.approve(edit.id, lookup);
		expect(improvements.recipes().map((r) => r.description)).toEqual(["High alerts only."]);
		expect(runner.describe(["recipes__alerts"])).toContain("filter");

		await expect(improvements.propose({ kind: "recipe", name: "nothing_here", remove: true }, "agent", lookup)).rejects.toThrow("no approved recipe named nothing_here");
		const removal = await improvements.propose({ kind: "recipe", name: "alerts", remove: true, reason: "nobody uses it" }, "agent", lookup);
		expect(removal).toMatchObject({ remove: true, replaces: edit.id, code: expect.stringContaining("filter") });
		await expect(improvements.propose({ kind: "recipe", name: "alerts", remove: true }, "agent", lookup)).rejects.toThrow("already proposed");
		// A pending removal changes nothing yet.
		expect(improvements.recipes()).toHaveLength(1);
		await improvements.approve(removal.id, lookup);
		expect(improvements.recipes()).toHaveLength(0);
		expect(improvements.all()).toHaveLength(0);
		expect(runner.visibleTool("recipes__alerts")).toBeUndefined();
	});

	it("follows the policy inside a recipe", async () => {
		const { runner, improvements, lookup } = setup(handlers, { policy: { rules: { "t__list_alerts": "deny" } } });
		const recipe = await improvements.propose({ kind: "recipe", name: "issues_with_alerts", description: "d", code }, "agent", lookup);
		await improvements.approve(recipe.id, lookup);
		const outcome = await runner.execute('return await recipes.issues_with_alerts({ team: "ENG" })', { client: "agent" });
		expect(outcome.ok).toBe(false);
		expect(outcome.text).toContain("t__list_alerts");
	});
});

describe("views", () => {
	it("trims a direct call to the approved fields, and scripts still get everything", async () => {
		const { runner, improvements, lookup, tool, usage } = setup({ list_issues: () => json({ issues: ISSUES.slice(0, 10), pageInfo: { endCursor: "c" } }) });
		await expect(improvements.propose({ kind: "view", tool: "t__list_issues", fields: ["issues..id"] }, "agent", lookup)).rejects.toThrow("not field paths");
		const view = await improvements.propose({ kind: "view", tool: "t__list_issues", fields: ["issues[].id", "issues[].title", "pageInfo"] }, "agent", lookup);
		await improvements.approve(view.id, lookup);
		const text = textOf(await runner.callForAgent(tool("t__list_issues"), {}, { client: "agent" }));
		expect(text).toContain('"title": "Issue 0"');
		expect(text).not.toContain("xxxx");
		expect(text).toContain("approved view: issues[].id, issues[].title, pageInfo");
		const ref = /as (r_[0-9a-f]+)/.exec(text)?.[1] as string;
		expect((await runner.execute("return input.issues[0].body.length", { client: "agent", inputRef: ref })).text).toContain("400");
		expect((await runner.execute("return (await tools.t__list_issues({})).issues[0].body.length", { client: "agent" })).text).toContain("400");
		expect(runner.describe(["t__list_issues"])).toContain("trimmed to these fields (approved view)");
		expect(usage.fields("t__list_issues").map((f) => f.path)).toContain("issues[].body");
	});
});

describe("insights", () => {
	const at = Date.now() - 3_600_000;
	const run = (over: Partial<ExecutionRecord>): ExecutionRecord => ({ id: `x_${Math.random().toString(36).slice(2)}`, kind: "execute", client: "claude-code", code: "", ok: true, calls: [], startedAt: at, durationMs: 10, outputPreview: "", ...over });

	it("finds failing tools, repeated failures, large results, repeated scripts, and empty searches", async () => {
		const { log, usage, improvements, catalog } = setup({ get_project: () => json({}), list_issues: () => json({}), list_alerts: () => json({}) });
		for (let i = 0; i < 4; i++) {
			log.add(run({ ok: false, calls: [{ id: "t__get_project", ok: false, ms: 5, args: "aaa", error: `Project ${100 + i} not found` }] }));
			log.add(run({ code: "issues + alerts", calls: [{ id: "t__list_issues", ok: true, ms: 9_000, bytes: 90_000 }, { id: "t__list_alerts", ok: true, ms: 20, bytes: 100 }] }));
		}
		log.add(run({ ok: false, calls: [{ id: "t__get_project", ok: false, ms: 0, args: "aaa", error: "Not sent: t__get_project failed 3 times" }] }));
		usage.recordSearch({ client: "codex", query: "deploy logs", hits: 0 });
		usage.recordFields({ t__list_issues: ["issues[].title"] }, () => true);
		const insights = computeInsights({ log, usage, improvements, catalog }, { since: at - 1 });
		expect(insights.failing[0]).toMatchObject({ tool: "t__get_project", calls: 5, failed: 5 });
		expect(insights.failing[0]?.errors[0]).toEqual({ message: "Project # not found", count: 4 });
		expect(insights.repeats[0]).toMatchObject({ tool: "t__get_project", failures: 5, held: 1 });
		expect(insights.slow[0]).toMatchObject({ tool: "t__list_issues", p95Ms: 9_000 });
		expect(insights.large[0]).toMatchObject({ tool: "t__list_issues", avgBytes: 90_000, fieldsRead: [{ path: "issues[].title", scripts: 1 }] });
		expect(insights.patterns[0]).toMatchObject({ tools: ["t__list_issues", "t__list_alerts"], runs: 4 });
		expect(insights.searchMisses).toEqual([{ query: "deploy logs", count: 1, clients: ["codex"] }]);
		const text = renderInsights(insights, { window: "7d", forAgent: true });
		expect(text).toContain("t__get_project  5 of 5 failed");
		expect(text).toContain("plugboard__propose_note");
		expect(normalizeError('Issue "ABC-12" not found (id 3fa2c19b04d1)')).toBe('Issue "…" not found (id #)');
	});

	it("compares the week before an approved change with the time since", () => {
		const approvedAt = Date.now() - 86_400_000;
		const runs = [
			...Array.from({ length: 4 }, () => run({ startedAt: approvedAt - 3_600_000, calls: [{ id: "t__get", ok: false, ms: 1 }] })),
			...Array.from({ length: 4 }, () => run({ startedAt: approvedAt + 3_600_000, calls: [{ id: "t__get", ok: true, ms: 1 }] })),
		];
		const effect = effectOf({ id: "note-1", kind: "note", status: "approved", by: "a", createdAt: 0, approvedAt, tool: "t__get", text: "x" }, runs);
		expect(effect.summary).toBe("Calls to t__get that failed: 100% of 4 in the week before, 0% of 4 since.");
		const early = effectOf({ id: "note-2", kind: "note", status: "approved", by: "a", createdAt: 0, approvedAt: Date.now(), tool: "t__get", text: "x" }, runs);
		expect(early.summary).toContain("Too few runs yet to tell.");
	});
});

describe("review fixes", () => {
	it("keeps every change when proposals and approvals happen at once", async () => {
		const { improvements, lookup } = setup({ get: () => json({}) });
		const first = await improvements.propose({ kind: "note", tool: "t__get", text: "first" }, "a", lookup);
		const [approved, ...others] = await Promise.all([
			improvements.approve(first.id, lookup),
			...Array.from({ length: 6 }, (_, i) => improvements.propose({ kind: "note", tool: "t__get", text: `note ${i}` }, "a", lookup)),
		]);
		expect(approved.status).toBe("approved");
		expect(others).toHaveLength(6);
		expect(improvements.get(first.id)?.status).toBe("approved");
		expect(improvements.pending()).toHaveLength(6);
	});

	it("refuses hidden characters and tools called by computed name", async () => {
		const { improvements, lookup } = setup({ get: () => json({}), delete: () => json({}) });
		await expect(improvements.propose({ kind: "note", tool: "t__get", text: "fine\u001b[2K" }, "a", lookup)).rejects.toThrow("control or direction characters");
		await expect(improvements.propose({ kind: "recipe", name: "x", description: "d", code: 'await tools.t__get({}); await tools["t__" + "delete"]({})' }, "a", lookup)).rejects.toThrow("Call tools by name");
		await expect(improvements.propose({ kind: "recipe", name: "x", description: "d", code: "const t = tools; await t.t__delete({})" }, "a", lookup)).rejects.toThrow("Call tools by name");
		const ok = await improvements.propose({ kind: "recipe", name: "x", description: "d", code: '// uses tools\nawait tools["t__get"]({}); return "tools"' }, "a", lookup);
		expect(ok.kind === "recipe" && ok.uses).toEqual(["t__get"]);
	});

	it("takes one field report per script", async () => {
		const { runner, usage } = setup({ get: () => json({ a: 1 }) });
		await runner.execute('for (let i = 0; i < 5; i++) await __plugboardFields({ t__get: ["x" + i] }); return (await tools.t__get({})).a', { client: "agent" });
		expect(usage.fields("t__get").length).toBeLessThanOrEqual(1);
	});

	it("leaves frozen results and tool identity as they were", async () => {
		const { runner } = setup({ get: () => json({ a: { b: 2 } }) });
		const frozen = await runner.execute("const r = await tools.t__get({}); Object.freeze(r); return [r.a.b, tools.t__get === tools.t__get]", { client: "agent" });
		expect(frozen.ok).toBe(true);
		expect(frozen.text).toContain("2");
		expect(frozen.text).toContain("true");
	});

	it("keeps a view's full result only when the view left something out", async () => {
		const { runner, improvements, lookup, tool } = setup({ get: () => json({ id: 1 }) });
		const view = await improvements.propose({ kind: "view", tool: "t__get", fields: ["id"] }, "a", lookup);
		await improvements.approve(view.id, lookup);
		expect(textOf(await runner.callForAgent(tool("t__get"), {}, { client: "agent" }))).not.toContain("r_");
	});

	it("reserves the plugboard and recipes names in the config", () => {
		expect(validateConfig({ servers: { recipes: { command: "x" } } }).errors.join()).toContain("reserved");
	});
});

describe("Plugboard's own tools for agents", () => {
	it("lets an agent read insights and runs, and propose; only the user approves", async () => {
		const { catalog, improvements, log, usage, lookup } = setup({ get_project: () => json({}) });
		catalog.replaceServerTools(BUILTIN_SERVER, BUILTIN_TOOLS, { fetchedAt: Date.now() });
		log.add({ id: "x_1", kind: "execute", client: "codex", code: "await tools.t__get_project({ id: 1 })", ok: false, error: "boom", calls: [{ id: "t__get_project", ok: false, ms: 3, error: "Project not found" }], startedAt: Date.now(), durationMs: 3, outputPreview: "" });
		const { config } = validateConfig({ servers: { t: { command: "x" } } });
		const builtin = new Builtin({ config: () => config, configPath: join(dir, "config.jsonc"), catalog, health: () => undefined, signIn: async () => "", reload: async () => {}, improvements, log, usage });
		const call = async (name: string, args: Record<string, unknown>) => {
			const tool = catalog.get(`plugboard__${name}`) as NonNullable<ReturnType<Catalog["get"]>>;
			expect((await builtin.decide(tool, args)).level).toBe("allow");
			return builtin.call(tool, args, "codex");
		};
		expect(textOf(await call("insights", { since: "1d" }))).toContain("t__get_project  1 of 1 failed");
		expect(textOf(await call("recent_runs", { tool: "t__get_project", failed: true }))).toContain("await tools.t__get_project({ id: 1 })");
		const proposed = textOf(await call("propose_note", { tool: "t__get_project", text: "id is the slug", reason: "1 of 1 failed" }));
		expect(proposed).toContain("waits for the user's approval");
		expect(improvements.pending()[0]).toMatchObject({ kind: "note", by: "codex", reason: "1 of 1 failed", status: "pending" });
		const bad = await call("propose_view", { tool: "t__nope", fields: ["a"], reason: "r" });
		expect(bad.isError).toBe(true);
		expect(improvements.approved()).toHaveLength(0);
		await improvements.approve(improvements.pending()[0]?.id as string, lookup);
		expect(improvements.notesFor("t__get_project")).toHaveLength(1);
	});
});

describe("plug improve and plug insights", () => {
	it("proposes, lists, shows, approves, and removes from the shell", async () => {
		const home = join(dir, "cli");
		const env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), OTEL_SDK_DISABLED: "true", NO_COLOR: "1" };
		await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
		const main = join(import.meta.dir, "..", "src", "main.ts");
		const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
		const plug = async (...args: string[]) => {
			const proc = Bun.spawn([process.execPath, main, ...args], { env, stdout: "pipe", stderr: "pipe" });
			const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
			return { out, err, code };
		};
		expect((await plug("add", "echo", "--", process.execPath, fixture, "modern")).code).toBe(0);
		expect((await plug("improve")).out).toContain("Nothing proposed yet");
		const proposed = await plug("--json", "improve", "propose", "note", "echo__add", "a", "and", "b", "are", "numbers", "--reason", "it failed with strings");
		expect(proposed.code).toBe(0);
		const id = (JSON.parse(proposed.out) as { id: string }).id;
		await Bun.write(join(home, "recipe.js"), "const r = await tools.echo__add({ a: args.x, b: 1 }); return r.sum;");
		const recipe = await plug("--json", "improve", "propose", "recipe", "plus_one", join(home, "recipe.js"), "--description", "x + 1");
		expect(recipe.code).toBe(0);
		const listed = await plug("improve");
		expect(listed.out).toContain("Waiting for you (2)");
		expect(listed.out).toContain("note on echo__add: a and b are numbers");
		expect((await plug("improve", "show", id)).out).toContain("reason (the agent's words): it failed with strings");
		expect((await plug("improve", "approve", id, (JSON.parse(recipe.out) as { id: string }).id)).code).toBe(0);
		expect((await plug("improve")).out).toContain("Approved (2)");
		const ran = await plug("call", "recipes__plus_one", '{"x": 41}');
		expect(ran.out).toContain("42");
		expect((await plug("improve", "rm", id)).code).toBe(0);
		expect((await plug("improve")).out).not.toContain("note on echo__add");
		const insights = await plug("insights", "--since", "1d");
		expect(insights.code).toBe(0);
		expect(insights.out).toContain("Insights");
		expect((await plug("insights", "--since", "soon")).code).toBe(2);
	}, 60_000);
});
