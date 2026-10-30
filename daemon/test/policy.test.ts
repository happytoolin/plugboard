import { describe, expect, it } from "bun:test";
import type { CatalogTool } from "../src/catalog/types.ts";
import { validateConfig } from "../src/config/validate.ts";
import { decide } from "../src/policy/policy.ts";

const tool = (id: string, annotations?: CatalogTool["annotations"]): CatalogTool => ({
	server: id.split("__")[0] as string,
	name: id.split("__")[1] as string,
	id,
	inputSchema: { type: "object" },
	hash: "h",
	...(annotations ? { annotations } : {}),
});

const config = (extra: Record<string, unknown> = {}) =>
	validateConfig({
		servers: { vercel: { url: "https://mcp.vercel.com", readOnly: true }, linear: { url: "https://mcp.linear.app/mcp" } },
		...extra,
	}).config;

describe("decide", () => {
	it("follows annotations by default", () => {
		expect(decide(config(), tool("linear__list_issues", { readOnlyHint: true })).level).toBe("allow");
		expect(decide(config(), tool("linear__delete_issue", { destructiveHint: true })).level).toBe("ask");
		expect(decide(config(), tool("linear__save_issue")).level).toBe("allow");
	});

	it("denies unmarked tools on read-only servers", () => {
		expect(decide(config(), tool("vercel__deploy")).level).toBe("deny");
		expect(decide(config(), tool("vercel__list_projects", { readOnlyHint: true })).level).toBe("allow");
	});

	it("lets exact rules beat globs, and specific globs beat broad ones", () => {
		const rules = { "*": "ask", "vercel__*": "deny", "vercel__get_*": "allow", vercel__deploy: "allow" };
		const c = config({ policy: { rules } });
		expect(decide(c, tool("vercel__deploy"))).toEqual({ level: "allow", reason: 'rule "vercel__deploy"' });
		expect(decide(c, tool("vercel__get_logs")).level).toBe("allow");
		expect(decide(c, tool("vercel__delete")).level).toBe("deny");
		expect(decide(c, tool("linear__list_issues", { readOnlyHint: true })).level).toBe("ask");
	});

	it("uses a fixed default instead of annotations", () => {
		expect(decide(config({ policy: { default: "ask" } }), tool("linear__list_issues", { readOnlyHint: true })).level).toBe("ask");
	});
});
