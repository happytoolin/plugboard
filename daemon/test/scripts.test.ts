import { describe, expect, it } from "bun:test";
import type { CallToolResult } from "@plugboard/mcp";
import { Catalog } from "../src/catalog/catalog.ts";
import type { UpstreamTool } from "../src/catalog/types.ts";
import { checkArgs } from "../src/codemode/args-check.ts";
import { ExecutionLog } from "../src/codemode/log.ts";
import { CodeRunner } from "../src/codemode/runner.ts";
import { inferSchema, mergeSchemas, ShapeStore } from "../src/codemode/shape.ts";
import { validateConfig } from "../src/config/validate.ts";
import { openStateDb } from "../src/state/db.ts";
import { detectHub, hubKind, isCodeModeTool, listExecutorTools, VIA_META } from "../src/upstream/hub.ts";
import type { UpstreamPool } from "../src/upstream/pool.ts";

/** Scripts that read like an SDK, and MCP servers that are hubs or run scripts of their own. */

type Handler = (args: Record<string, unknown>) => CallToolResult;
const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const textOf = (result: CallToolResult) => result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

function setup(servers: Record<string, { tools: UpstreamTool[]; handlers: Record<string, Handler>; instructions?: string }>) {
	const db = openStateDb(":memory:");
	const catalog = new Catalog(db);
	for (const [name, server] of Object.entries(servers)) catalog.replaceServerTools(name, server.tools, { fetchedAt: Date.now(), ...(server.instructions ? { instructions: server.instructions } : {}) });
	const sent: { server: string; name: string; args: Record<string, unknown> }[] = [];
	const pool = {
		get: (server: string) => ({
			callTool: async (name: string, args: Record<string, unknown>) => {
				sent.push({ server, name, args });
				return (servers[server]?.handlers[name] as Handler)(args);
			},
		}),
	} as unknown as UpstreamPool;
	const { config } = validateConfig({ servers: Object.fromEntries(Object.keys(servers).map((name) => [name, { command: "x" }])) });
	const runner = new CodeRunner({ catalog, pool, config: () => config, log: new ExecutionLog(db), shapes: new ShapeStore(db) });
	return { runner, catalog, sent };
}

const ISSUE_TOOLS: UpstreamTool[] = [
	{
		name: "get_issue",
		description: "One issue.",
		inputSchema: { type: "object", properties: { id: { type: "string" }, includeComments: { type: "boolean" }, state: { type: "string", enum: ["open", "closed"] } }, required: ["id"] },
	},
	{ name: "list_issues", description: "Issues.", inputSchema: { type: "object", properties: { limit: { type: "number" } } } },
];

describe("scripts that read like an SDK", () => {
	const issues = () =>
		setup({
			"issue-tracker": {
				tools: ISSUE_TOOLS,
				handlers: { get_issue: (args) => json({ id: args.id, title: "Bug", assignee: null }), list_issues: () => json({ nodes: [{ id: "A", title: "x" }] }) },
			},
		});

	it("calls tools through their server: tools.<server>.<tool>", async () => {
		const { runner } = issues();
		const outcome = await runner.execute('const a = await tools.issue_tracker.get_issue({ id: "A" }); const b = await tools.issue_tracker__get_issue({ id: "B" }); return [a.id, b.id, "issue_tracker" in tools, Object.keys(tools.issue_tracker)]', { client: "agent" });
		expect(outcome.ok).toBe(true);
		expect(outcome.text).toContain('"A"');
		expect(outcome.text).toContain('"B"');
		expect(outcome.text).toContain("true");
		expect(outcome.text).toContain('"list_issues"');
	});

	it("declares only the best match in search when no other comes close", async () => {
		const { runner } = setup({
			tracker: {
				tools: [
					{ name: "list_issues", description: "List issues.", inputSchema: { type: "object", properties: { limit: { type: "number" } } } },
					{ name: "get_issue", description: "Get one issue.", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
					{ name: "list_teams", description: "List teams; each has issues.", inputSchema: { type: "object", properties: {} } },
				],
				handlers: {},
			},
		});
		const clear = await runner.search("list issues");
		expect(clear).toContain("Declaration of the best match");
		expect(clear.match(/\(args: \{/g)).toHaveLength(1);
		const close = await runner.search("issue");
		expect(close).toContain("Declarations of the top 2");
	});

	it("suggests the tool meant when a name is misspelled", async () => {
		const { runner } = issues();
		const outcome = await runner.execute('return await tools.issue_tracker.get_isue({ id: "A" })', { client: "agent" });
		expect(outcome.text).toContain("tools.issue_tracker.get_isue does not exist. Did you mean tools.issue_tracker.get_issue?");
	});

	it("checks arguments before sending, and says what to change", async () => {
		const { runner, sent } = issues();
		const outcome = await runner.execute('return await tools.issue_tracker.get_issue({ ID: "A", state: "done" })', { client: "agent" });
		expect(outcome.text).toContain('Not sent: tools.issue_tracker.get_issue: missing "id" (a string); you passed "ID", did you mean "id"?; "state" must be one of "open", "closed".');
		expect(sent).toHaveLength(0);
		const tool = (id: string) => ({ id, server: "s", name: "x", hash: "h", inputSchema: ISSUE_TOOLS[0]?.inputSchema as Record<string, unknown> });
		expect(checkArgs(tool("s__x"), { id: 5 })).toContain('"id" should be a string, not a whole number');
		expect(checkArgs(tool("s__x"), { id: "A", extra: 1 })).toBeUndefined();
		expect(checkArgs(tool("s__x"), { id: "A", includeComment: true })).toContain('unknown argument "includeComment"; did you mean "includeComments"?');
		expect(checkArgs(tool("s__x"), { id: "A" })).toBeUndefined();
	});

	it("lets the server fill in a required field that has a default", () => {
		// Supabase's list_tables: both fields required in the schema, both with defaults.
		const inputSchema = { type: "object", properties: { schemas: { type: "array", default: ["public"] }, verbose: { type: "boolean", default: false }, name: { type: "string" } }, required: ["schemas", "verbose", "name"] };
		const tool = { id: "supabase__list_tables", server: "supabase", name: "list_tables", hash: "h", inputSchema };
		expect(checkArgs(tool, { name: "x" })).toBeUndefined();
		expect(checkArgs(tool, {})).toContain('missing "name"');
		expect(checkArgs(tool, {})).not.toContain('missing "schemas"');
	});

	it("says why a circular or BigInt return value can't come back", async () => {
		const { runner } = setup({});
		const circular = await runner.execute("const a = {}; a.self = a; return a;", { client: "agent" });
		expect(circular.text).toContain("refers to itself, which JSON can't hold");
		const big = await runner.execute("return 10n;", { client: "agent" });
		expect(big.text).toContain("holds a BigInt");
	});

	it("names the tool in its errors", async () => {
		const { runner } = setup({ t: { tools: [{ name: "boom", inputSchema: { type: "object" } }], handlers: { boom: () => ({ content: [{ type: "text", text: "Rate limited" }], isError: true }) } } });
		const outcome = await runner.execute("try { await tools.t.boom({}) } catch (e) { return e.message }", { client: "agent" });
		expect(outcome.text).toContain("t__boom: Rate limited");
	});

	it("describes each tool once, and cuts long descriptions in search, not in describe", async () => {
		const long = "Runs a query. ".repeat(400);
		const { runner } = setup({ big: { tools: [{ name: "query_rows", description: long, inputSchema: { type: "object" } }], handlers: {} } });
		const described = runner.describe(["big__query_rows", "big__query_rows"]);
		expect(described.match(/query_rows\(args/g)).toHaveLength(1);
		expect(described).toContain("(1,600 more characters)");
		const found = await runner.search("query rows");
		expect(found).toContain('… (cut here: describe({ tools: ["big__query_rows"] }) shows more of its 5,600 characters)');
		expect(found.length).toBeLessThan(3_000);
	});

	it("learns result types from calls and shows them in the declaration", async () => {
		const { runner } = issues();
		expect(runner.describe(["issue_tracker__get_issue"])).toContain("No result type yet");
		await runner.execute('await tools.issue_tracker.get_issue({ id: "A" })', { client: "agent" });
		const described = runner.describe(["issue_tracker__get_issue"]);
		expect(described).toContain("issue_tracker: {");
		expect(described).toContain("get_issue(args: {");
		expect(described).toContain("Promise<{ assignee: null; id: string; title: string; }>");
		expect(described).toContain("learned from earlier calls");
		expect(mergeSchemas(inferSchema({ a: 1, b: "x" }), inferSchema({ a: 2 }))).toEqual({ type: "object", properties: { a: { type: "number" }, b: { type: "string" } }, required: ["a"] });
	});

	it("shows what came back when a script misreads a result", async () => {
		const { runner } = issues();
		const outcome = await runner.execute("const r = await tools.issue_tracker.list_issues({}); return r.issues.length", { client: "agent" });
		expect(outcome.ok).toBe(false);
		expect(outcome.text).toContain("Hint: the results this script got look like this:\n- issue_tracker__list_issues returned { nodes: { id: string; title: string }[] }");
	});
});

describe("servers that are hubs or run their own scripts", () => {
	const EXECUTOR: UpstreamTool[] = [
		{ name: "integrations", inputSchema: { type: "object", properties: { limit: { type: "integer" }, offset: { type: "integer" } } } },
		{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" }, integration: { type: "string" } }, required: ["query"] } },
		{ name: "invoke", inputSchema: { type: "object", properties: { tool: { type: "string" }, arguments: { type: "object" } }, required: ["tool", "arguments"] } },
	];
	const CODE: UpstreamTool = { name: "execute", description: "Run a script.", inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } };

	it("recognizes a gateway and a code-mode tool", () => {
		expect(detectHub(EXECUTOR)).toBe("executor");
		expect(detectHub(ISSUE_TOOLS)).toBeUndefined();
		expect(isCodeModeTool(CODE)).toBe(true);
		expect(isCodeModeTool({ name: "create_snippet", inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } })).toBe(false);
		expect(hubKind([{ ...CODE, id: "x__execute", server: "x", hash: "h", inputSchema: CODE.inputSchema as Record<string, unknown> }])).toBe("code-mode");
	});

	it("lists every tool behind a gateway, page by page, with each account apart", async () => {
		const pages: Record<string, unknown[]> = {
			github: [{ id: "tools.github.org.work.create_issue", name: "create_issue", description: "New issue.", inputSchema: { type: "object", properties: { title: { type: "string" } } }, annotations: { requiresApproval: true } }],
			"github:home": [{ id: "tools.github.user.home.create_issue", name: "create_issue", inputSchema: { type: "object" } }],
			chrome: Array.from({ length: 25 }, (_, i) => ({ id: `tools.chrome.org.default.t${i}`, name: `t${i}`, inputSchema: { type: "object" } })),
		};
		const tools = await listExecutorTools({
			callTool: async (name, args) => {
				if (name === "integrations") {
					return json({
						items: [
							{ integration: "github", owner: "org", connection: "work" },
							{ integration: "github", owner: "user", connection: "home" },
							{ integration: "chrome", owner: "org", connection: "default" },
						],
						hasMore: false,
					}) as never;
				}
				const key = args.integration === "github" && args.connection === "home" ? "github:home" : String(args.integration);
				const all = pages[key] ?? [];
				const offset = Number(args.offset ?? 0);
				return json({ items: all.slice(offset, offset + 20), hasMore: offset + 20 < all.length, nextOffset: offset + 20 }) as never;
			},
		});
		expect(tools.map((tool) => tool.name).slice(0, 2)).toEqual(["github_work__create_issue", "github_home__create_issue"]);
		expect(tools.filter((tool) => tool.name.startsWith("chrome__"))).toHaveLength(25);
		expect(tools[0]?._meta?.[VIA_META]).toEqual({ tool: "invoke", id: "tools.github.org.work.create_issue" });
		expect(tools[0]?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
	});

	it("calls an unwrapped tool through the gateway's invoke", async () => {
		const inner: UpstreamTool = { name: "github__create_issue", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] }, _meta: { [VIA_META]: { tool: "invoke", id: "tools.github.org.work.create_issue" } } };
		const { runner, sent } = setup({ executor: { tools: [inner], handlers: { invoke: (args) => json({ ok: true, got: args }) } } });
		const outcome = await runner.execute('return await tools.executor.github__create_issue({ title: "Bug" })', { client: "agent" });
		expect(outcome.ok).toBe(true);
		expect(sent).toEqual([{ server: "executor", name: "invoke", args: { tool: "tools.github.org.work.create_issue", arguments: { title: "Bug" } } }]);
	});

	it("tells agents to send a script straight to a code-mode tool, with what the server says about itself", async () => {
		const { runner } = setup({ hub: { tools: [CODE], handlers: {}, instructions: "Scripts use api.call(name, args)." } });
		expect(await runner.search("run script", { client: "agent" })).toContain("[runs its own scripts: send yours to it with call]");
		const described = runner.describe(["hub__execute"]);
		expect(described).toContain('Send your script straight to it: call({ tool: "hub__execute", args: { code: "…" } })');
		expect(described).toContain("//   Scripts use api.call(name, args).");
	});
});
