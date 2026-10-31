import { describe, expect, it } from "bun:test";
import type { CatalogTool } from "../src/catalog/types.ts";
import { validateConfig } from "../src/config/validate.ts";
import { reviewServer, reviewTool } from "../src/policy/review.ts";

const tool = (id: string, options: { annotations?: CatalogTool["annotations"]; props?: string[]; description?: string } = {}): CatalogTool => ({
	server: id.split("__")[0] as string,
	name: id.split("__")[1] as string,
	id,
	inputSchema: { type: "object", properties: Object.fromEntries((options.props ?? []).map((p) => [p, { type: "string" }])) },
	hash: "h",
	...(options.annotations ? { annotations: options.annotations } : {}),
	...(options.description ? { description: options.description } : {}),
});

const config = (extra: Record<string, unknown> = {}) =>
	validateConfig({ servers: { db: { url: "https://db.example/mcp" }, ro: { url: "https://ro.example/mcp", readOnly: true } }, ...extra }).config;

describe("tool review", () => {
	it("sorts tools by the server's labels", () => {
		expect(reviewTool(tool("db__list_tables", { annotations: { readOnlyHint: true } })).kind).toBe("read");
		expect(reviewTool(tool("db__drop_table", { annotations: { destructiveHint: true } })).kind).toBe("destructive");
		expect(reviewTool(tool("db__create_table", { annotations: { readOnlyHint: false, destructiveHint: false } })).kind).toBe("change");
		expect(reviewTool(tool("db__ask_agent")).kind).toBe("unlabeled");
	});

	it("spots tools that take a whole program, query, command, or request", () => {
		const text = (t: CatalogTool) => reviewTool(t).flags.find((f) => f.type === "anything")?.text;
		expect(text(tool("db__execute_sql", { props: ["sql"] }))).toContain("any SQL");
		expect(text(tool("db__query_laminar_sql", { props: ["query"] }))).toContain("any SQL");
		expect(text(tool("db__run_script", { props: ["code"], description: "Execute Python in a sandbox" }))).toContain("any code");
		expect(text(tool("db__exec", { props: ["command"] }))).toContain("any command");
		expect(text(tool("db__api_request", { props: ["method", "path", "body"] }))).toContain("any API request");
		// Search tools take a query; transfer codes are not programs.
		expect(text(tool("db__search_docs", { props: ["query"], description: "Search the documentation" }))).toBeUndefined();
		expect(text(tool("db__accept_transfer", { props: ["code"], description: "Accept a project transfer with its code" }))).toBeUndefined();
	});

	it("flags secrets and labels that disagree with the name, by the verb at either end", () => {
		const types = (t: CatalogTool) => reviewTool(t).flags.map((f) => f.type);
		expect(types(tool("db__get_connection_string", { annotations: { readOnlyHint: true } }))).toEqual(["secrets"]);
		expect(types(tool("db__create_sdk_key", { annotations: { readOnlyHint: false, destructiveHint: false } }))).toEqual(["secrets"]);
		expect(types(tool("db__delete_branch", { annotations: { readOnlyHint: true } }))).toEqual(["label"]);
		expect(types(tool("db__post_search", { annotations: { destructiveHint: true } }))).toEqual([]);
		expect(types(tool("db__search_pages", { annotations: { destructiveHint: true } }))).toEqual(["label"]);
		expect(types(tool("db__issue_read", { annotations: { destructiveHint: true } }))).toEqual(["label"]);
		// A noun in the middle is not a verb: get_agent_run only reads.
		expect(types(tool("db__get_agent_run", { annotations: { readOnlyHint: true } }))).toEqual([]);
	});
});

describe("server review", () => {
	const tools = [
		tool("db__list_tables", { annotations: { readOnlyHint: true } }),
		tool("db__execute_sql", { props: ["sql"], annotations: { readOnlyHint: false, destructiveHint: false } }),
		tool("db__get_connection_string", { annotations: { readOnlyHint: true } }),
		tool("db__drop_table", { annotations: { destructiveHint: true } }),
	];

	it("counts, puts flagged tools first, and sums it up in one line", () => {
		const review = reviewServer(config(), "db", tools);
		expect(review.counts).toEqual({ read: 2, change: 1, destructive: 1, unlabeled: 0 });
		expect(review.tools.slice(0, 2).map((t) => t.id)).toEqual(["db__execute_sql", "db__get_connection_string"]);
		expect(review.summary).toBe("4 tools: 2 only read, 1 change data, 1 can delete. 1 tool can do anything, 1 may reveal secrets.");
	});

	it("suggests asking first only for flagged tools that run without asking, and never for a tool the user ruled on", () => {
		const changes = (c: ReturnType<typeof config>) => reviewServer(c, "db", tools).suggestions.map((s) => s.changes);
		expect(changes(config())).toEqual([[{ tool: "db__execute_sql", set: "ask" }], [{ tool: "db__get_connection_string", set: "ask" }]]);
		expect(changes(config({ policy: { rules: { db__execute_sql: "allow" } } }))).toEqual([[{ tool: "db__get_connection_string", set: "ask" }]]);
		// drop_table already asks (destructive), and with "ask" as the default nothing runs unasked.
		expect(changes(config({ policy: { default: "ask" } }))).toEqual([]);
	});
});
