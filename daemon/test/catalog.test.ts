import { describe, expect, it } from "bun:test";
import { Catalog } from "../src/catalog/catalog.ts";
import { toolId } from "../src/catalog/ids.ts";
import type { UpstreamTool } from "../src/catalog/types.ts";
import { openStateDb } from "../src/state/db.ts";

const none: ReadonlySet<string> = new Set();

function tool(name: string, description: string, properties: Record<string, unknown> = {}, extra: Partial<UpstreamTool> = {}): UpstreamTool {
	return { name, description, inputSchema: { type: "object", properties }, ...extra };
}

const linearTools = (): UpstreamTool[] => [
	tool(
		"list_issues",
		"List issues in the user's Linear workspace. Filter by assignee, state, or team.",
		{ assignee: { type: "string" }, state: { type: "string" }, team: { type: "string" }, limit: { type: "number" } },
		{ annotations: { readOnlyHint: true } },
	),
	tool("get_issue", "Retrieve a Linear issue by its ID or identifier.", { id: { type: "string" } }, { annotations: { readOnlyHint: true } }),
	tool("save_issue", "Create or update a Linear issue.", {
		id: { type: "string" },
		title: { type: "string" },
		description: { type: "string" },
		labels: { type: "array", items: { type: "object", properties: { labelName: { type: "string" } } } },
	}),
	tool("list_teams", "List the teams in the workspace. Each team owns issues and cycles.", { query: { type: "string" } }),
];

const awsTools = (): UpstreamTool[] => [
	tool("aws___list_regions", "List all AWS regions available to the account.", {}),
	tool("aws___search_documentation", "Search AWS documentation for a phrase.", { searchPhrase: { type: "string" }, limit: { type: "number" } }),
];

const githubTools = (): UpstreamTool[] => [
	tool("create_pull_request", "Open a pull request on a repository.", { repo: { type: "string" }, head: { type: "string" } }),
	tool("list_commits", "List commits on a branch.", { repo: { type: "string" }, branch: { type: "string" } }),
	tool("get_file_contents", "Read a file from a repository.", { repo: { type: "string" }, path: { type: "string" } }),
	tool("search_code", "Search code across repositories.", { query: { type: "string" } }),
];

function seeded(): Catalog {
	const catalog = new Catalog(openStateDb(":memory:"));
	catalog.replaceServerTools("linear", linearTools(), { fetchedAt: 1_000 });
	catalog.replaceServerTools("aws", awsTools(), { fetchedAt: 2_000, ttlMs: 60_000 });
	catalog.replaceServerTools("github", githubTools(), { fetchedAt: 3_000 });
	return catalog;
}

describe("toolId", () => {
	it("drops a leading copy of the server name", () => {
		expect(toolId("aws", "aws___list_regions", none)).toBe("aws__list_regions");
		expect(toolId("chrome-devtools", "chrome_devtools_click", none)).toBe("chrome_devtools__click");
	});

	it("matches the server prefix case-insensitively and keeps the tool name's case", () => {
		expect(toolId("aws", "AWS_ListRegions", none)).toBe("aws__ListRegions");
		expect(toolId("Chrome.Devtools", "chrome-devtools click", none)).toBe("Chrome_Devtools__click");
	});

	it("keeps the whole name when nothing would remain or the prefix is not a whole word", () => {
		expect(toolId("linear", "list_teams", none)).toBe("linear__list_teams");
		expect(toolId("linear", "linear", none)).toBe("linear__linear");
		expect(toolId("linear", "linear_", none)).toBe("linear__linear_");
		expect(toolId("git", "github_search", none)).toBe("git__github_search");
	});

	it("replaces characters that are not identifier characters", () => {
		expect(toolId("my server", "get/user:info", none)).toBe("my_server__get_user_info");
		expect(toolId("s", "a.b-c d$e", none)).toBe("s__a_b_c_d$e");
	});

	it("prefixes a leading digit with an underscore, per part", () => {
		expect(toolId("1password", "get_item", none)).toBe("_1password__get_item");
		expect(toolId("op", "2fa_code", none)).toBe("op___2fa_code");
	});

	it("appends _2, _3, … on collision", () => {
		const taken = new Set(["linear__get_issue", "linear__get_issue_2"]);
		expect(toolId("linear", "get_issue", taken)).toBe("linear__get_issue_3");
		expect(toolId("linear", "get_issue", new Set(["linear__get_issue"]))).toBe("linear__get_issue_2");
		expect(toolId("linear", "get_issue", none)).toBe("linear__get_issue");
	});
});

describe("replaceServerTools", () => {
	it("reports every tool as added on first load", () => {
		const catalog = new Catalog(openStateDb(":memory:"));
		const diff = catalog.replaceServerTools("linear", linearTools(), { fetchedAt: 1 });
		expect(diff.added.sort()).toEqual(["linear__get_issue", "linear__list_issues", "linear__list_teams", "linear__save_issue"]);
		expect(diff.removed).toEqual([]);
		expect(diff.changed).toEqual([]);
	});

	it("reports nothing for an identical refresh, even with reordered schema keys", () => {
		const catalog = seeded();
		const reordered = linearTools().map((t) => ({
			...t,
			inputSchema: { properties: (t.inputSchema as { properties: object }).properties, type: "object" },
		})) as UpstreamTool[];
		const diff = catalog.replaceServerTools("linear", reordered.reverse(), { fetchedAt: 5 });
		expect(diff).toEqual({ added: [], removed: [], changed: [] });
	});

	it("reports added, removed, and changed tools by id", () => {
		const catalog = seeded();
		const next = linearTools()
			.filter((t) => t.name !== "list_teams")
			.map((t) => (t.name === "get_issue" ? { ...t, description: "Fetch one issue." } : t));
		next.push(tool("list_projects", "List projects.", {}));
		const diff = catalog.replaceServerTools("linear", next, { fetchedAt: 9 });
		expect(diff).toEqual({ added: ["linear__list_projects"], removed: ["linear__list_teams"], changed: ["linear__get_issue"] });
		expect(catalog.get("linear__list_teams")).toBeUndefined();
		expect(catalog.get("linear__get_issue")?.description).toBe("Fetch one issue.");
	});

	it("detects a changed schema or annotation", () => {
		const catalog = seeded();
		const next = linearTools().map((t) => {
			if (t.name === "list_teams") return { ...t, inputSchema: { type: "object", properties: { query: { type: "string" }, extra: { type: "string" } } } };
			if (t.name === "list_issues") return { ...t, annotations: { readOnlyHint: false } };
			return t;
		});
		const diff = catalog.replaceServerTools("linear", next, { fetchedAt: 9 });
		expect(diff.changed.sort()).toEqual(["linear__list_issues", "linear__list_teams"]);
	});

	it("keeps ids stable across refreshes", () => {
		const catalog = new Catalog(openStateDb(":memory:"));
		catalog.replaceServerTools("x", [tool("a-b", ""), tool("a_b", "")], { fetchedAt: 1 });
		const before = catalog.tools("x").map((t) => [t.name, t.id]);
		expect(new Set(before.map(([, id]) => id)).size).toBe(2);
		catalog.replaceServerTools("x", [tool("a_b", ""), tool("a-b", "")], { fetchedAt: 2 });
		expect(catalog.tools("x").map((t) => [t.name, t.id])).toEqual(before);
	});

	it("keeps a tool's id when another tool is removed", () => {
		const catalog = new Catalog(openStateDb(":memory:"));
		catalog.replaceServerTools("x", [tool("a-b", ""), tool("a_b", "")], { fetchedAt: 1 });
		const second = catalog.find("x", "a_b")?.id;
		catalog.replaceServerTools("x", [tool("a_b", "")], { fetchedAt: 2 });
		expect(catalog.find("x", "a_b")?.id).toBe(second as string);
	});

	it("gives colliding tools in different servers distinct ids", () => {
		const catalog = new Catalog(openStateDb(":memory:"));
		catalog.replaceServerTools("a_b", [tool("c", "")], { fetchedAt: 1 });
		catalog.replaceServerTools("a-b", [tool("c", "")], { fetchedAt: 1 });
		expect(catalog.get("a_b__c")?.server).toBe("a_b");
		expect(catalog.get("a_b__c_2")?.server).toBe("a-b");
	});

	it("round-trips tool fields", () => {
		const catalog = seeded();
		const found = catalog.get("linear__list_issues");
		expect(found?.annotations).toEqual({ readOnlyHint: true });
		expect(found?.hash).toMatch(/^[0-9a-f]{64}$/);
		expect(found?.outputSchema).toBeUndefined();
		const withOutput = tool("t", "d", {}, { title: "T", outputSchema: { type: "object" } });
		catalog.replaceServerTools("y", [withOutput], { fetchedAt: 1 });
		expect(catalog.get("y__t")).toMatchObject({ title: "T", outputSchema: { type: "object" } });
	});
});

describe("lookup", () => {
	it("sorts tools by server then id", () => {
		const tools = seeded().tools();
		expect(tools.map((t) => t.server)).toEqual(["aws", "aws", "github", "github", "github", "github", "linear", "linear", "linear", "linear"]);
		expect(tools[0]?.id).toBe("aws__list_regions");
		expect(seeded().tools("linear").map((t) => t.id)).toEqual(["linear__get_issue", "linear__list_issues", "linear__list_teams", "linear__save_issue"]);
	});

	it("finds by id and by upstream server + name", () => {
		const catalog = seeded();
		expect(catalog.get("aws__list_regions")?.name).toBe("aws___list_regions");
		expect(catalog.find("aws", "aws___list_regions")?.id).toBe("aws__list_regions");
		expect(catalog.find("aws", "list_regions")).toBeUndefined();
		expect(catalog.get("nope")).toBeUndefined();
	});

	it("describes servers", () => {
		expect(seeded().servers()).toEqual([
			{ server: "aws", toolCount: 2, fetchedAt: 2_000, ttlMs: 60_000 },
			{ server: "github", toolCount: 4, fetchedAt: 3_000 },
			{ server: "linear", toolCount: 4, fetchedAt: 1_000 },
		]);
	});

	it("updates server info on refresh", () => {
		const catalog = seeded();
		catalog.replaceServerTools("aws", awsTools().slice(0, 1), { fetchedAt: 7_000 });
		expect(catalog.servers().find((s) => s.server === "aws")).toEqual({ server: "aws", toolCount: 1, fetchedAt: 7_000 });
	});
});

describe("removeServer", () => {
	it("clears tools, server info, and search results", () => {
		const catalog = seeded();
		expect(catalog.search("issue").length).toBeGreaterThan(0);
		catalog.removeServer("linear");
		expect(catalog.search("issue")).toEqual([]);
		expect(catalog.tools("linear")).toEqual([]);
		expect(catalog.servers().map((s) => s.server)).toEqual(["aws", "github"]);
		expect(catalog.search("regions").map((h) => h.id)).toEqual(["aws__list_regions"]);
	});

	it("leaves no stale search rows when tools are removed by a refresh", () => {
		const catalog = seeded();
		catalog.replaceServerTools("linear", linearTools().filter((t) => t.name !== "get_issue"), { fetchedAt: 2 });
		expect(catalog.search("identifier")).toEqual([]);
		expect(catalog.search("issue").map((h) => h.id)).not.toContain("linear__get_issue");
	});
});

describe("search", () => {
	it("finds list_issues for 'issue' and matches word parts and prefixes", () => {
		const catalog = seeded();
		expect(catalog.search("issue").map((h) => h.id)).toContain("linear__list_issues");
		expect(catalog.search("issues")[0]?.id).toBe("linear__list_issues");
		expect(catalog.search("regio").map((h) => h.id)).toEqual(["aws__list_regions"]);
		expect(catalog.search("ISSUE")[0]?.score).toBeGreaterThan(0);
	});

	it("matches camelCase parameter names, nested ones included", () => {
		const catalog = seeded();
		expect(catalog.search("phrase").map((h) => h.id)).toEqual(["aws__search_documentation"]);
		expect(catalog.search("label").map((h) => h.id)).toEqual(["linear__save_issue"]);
	});

	it("matches the server name", () => {
		const hits = seeded().search("aws").map((h) => h.id);
		expect(hits).toEqual(expect.arrayContaining(["aws__list_regions", "aws__search_documentation"]));
	});

	it("ranks a name match above a description-only match", () => {
		const hits = seeded().search("issue");
		const ids = hits.map((h) => h.id);
		expect(ids).toContain("linear__list_teams");
		expect(ids.indexOf("linear__list_teams")).toBeGreaterThan(ids.indexOf("linear__list_issues"));
		expect(ids.indexOf("linear__list_teams")).toBeGreaterThan(ids.indexOf("linear__get_issue"));
		const teams = hits.find((h) => h.id === "linear__list_teams");
		const getIssue = hits.find((h) => h.id === "linear__get_issue");
		expect(getIssue?.score).toBeGreaterThan(teams?.score as number);
	});

	it("ranks a two-token match above a one-token match", () => {
		const hits = seeded().search("list issue");
		expect(hits[0]?.id).toBe("linear__list_issues");
		const [first, ...rest] = hits;
		expect(rest.length).toBeGreaterThan(0);
		for (const hit of rest) expect(first?.score).toBeGreaterThan(hit.score);
	});

	it("respects the server filter and the limit", () => {
		const catalog = seeded();
		expect(catalog.search("list", { server: "aws" }).map((h) => h.id)).toEqual(["aws__list_regions"]);
		expect(catalog.search("list", { server: "nope" })).toEqual([]);
		expect(catalog.search("list", { limit: 2 })).toHaveLength(2);
		expect(catalog.search("list").length).toBeLessThanOrEqual(8);
	});

	it("defaults to 8 hits and caps at 50", () => {
		const catalog = new Catalog(openStateDb(":memory:"));
		const many = Array.from({ length: 80 }, (_, i) => tool(`fetch_item_${i}`, "Fetch an item."));
		catalog.replaceServerTools("bulk", many, { fetchedAt: 1 });
		expect(catalog.search("fetch")).toHaveLength(8);
		expect(catalog.search("fetch", { limit: 500 })).toHaveLength(50);
		expect(catalog.search("fetch", { limit: 0 })).toHaveLength(1);
	});

	it("returns nothing for an empty or symbol-only query", () => {
		const catalog = seeded();
		expect(catalog.search("")).toEqual([]);
		expect(catalog.search("   ")).toEqual([]);
		expect(catalog.search('"*()-:')).toEqual([]);
	});

	it("survives FTS5 syntax in the query", () => {
		const catalog = seeded();
		for (const query of ['"', "*", "(", ")", "NEAR", "NEAR(a b)", "-", "issue -list", "name:issue", 'issue" OR "x', "a AND", "^issue", "issue*", "{a}", "'", "list_issues:"]) {
			expect(() => catalog.search(query)).not.toThrow();
		}
		expect(catalog.search("name:issue").map((h) => h.id)).toContain("linear__list_issues");
		expect(catalog.search('"issue"*')[0]?.id).toBeDefined();
	});

	it("returns full tool data with a score", () => {
		const hit = seeded().search("get_issue")[0];
		expect(hit).toMatchObject({ server: "linear", name: "get_issue", id: "linear__get_issue" });
		expect(hit?.inputSchema).toBeDefined();
		expect(hit?.score).toBeGreaterThan(0);
	});
});

describe("ranking what an agent means", () => {
	const ranked = (tools: UpstreamTool[], query: string) => {
		const catalog = new Catalog(openStateDb(":memory:"));
		catalog.replaceServerTools("s", tools, { fetchedAt: 1 });
		return catalog.search(query).map((hit) => hit.name);
	};

	it("puts the word itself above a longer word it starts", () => {
		expect(ranked([tool("get_kms_issuer", "Get a KMS issuer."), tool("get_issue", "Get one issue.")], "get issue")[0]).toBe("get_issue");
	});

	it("matches plurals both ways", () => {
		expect(ranked([tool("get_issue", "Get one issue."), tool("list_teams", "Teams.")], "issues")).toEqual(["get_issue"]);
		expect(ranked([tool("list_issues", "Issues."), tool("list_teams", "Teams.")], "issue")[0]).toBe("list_issues");
	});

	it("knows other names for the same action", () => {
		expect(ranked([tool("save_issue", "Create or update an issue."), tool("list_issue_labels", "Labels of issues.")], "create issue")[0]).toBe("save_issue");
	});

	it("prefers the tool the whole query describes, with the tightest name", () => {
		expect(ranked([tool("list_access_group_projects", "Projects in an access group."), tool("list_projects", "List projects.")], "list projects")[0]).toBe("list_projects");
	});

	it("puts tools that read above tools that change things, unless the query asks for a change", () => {
		const tools = [tool("create_deployment", "Create a deployment."), tool("list_deployments", "List deployments.")];
		expect(ranked(tools, "deployment")[0]).toBe("list_deployments");
		expect(ranked(tools, "create deployment")[0]).toBe("create_deployment");
	});

	it("finds a tool by the actions it bundles in a short enum, not by a long list of fields", () => {
		const read = tool("pull_request_read", "Read a pull request.", { method: { type: "string", enum: ["get", "get_diff", "get_files"] } });
		const listing = tool("list_commits", "Commits.", { fields: { type: "string", enum: Array.from({ length: 20 }, (_, i) => (i === 0 ? "diff" : `f${i}`)) } });
		expect(ranked([read, listing, tool("list_teams", "Teams.")], "diff")).toEqual(["pull_request_read"]);
	});

	it("matches an abbreviation in the tool's name", () => {
		expect(ranked([tool("get_project_env", "Variables of a project."), tool("list_teams", "Teams.")], "environment variables")[0]).toBe("get_project_env");
	});
});

describe("searching with a huge query", () => {
	it("answers at once, using only the first words", () => {
		const catalog = new Catalog(openStateDb(":memory:"));
		catalog.replaceServerTools("linear", [{ name: "list_issues", description: "List issues", inputSchema: { type: "object" } }], { fetchedAt: Date.now() });
		const started = performance.now();
		const hits = catalog.search(`list issues ${"word".repeat(3)} `.repeat(90_000));
		expect(performance.now() - started).toBeLessThan(500);
		expect(hits.map((hit) => hit.id)).toEqual(["linear__list_issues"]);
	});
});
