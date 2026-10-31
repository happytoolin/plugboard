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

	it("asks the user about unmarked tools on read-only servers", () => {
		expect(decide(config(), tool("vercel__deploy"))).toMatchObject({ level: "ask", kind: "read-only" });
		expect(decide(config(), tool("vercel__delete_project", { destructiveHint: true })).level).toBe("ask");
		expect(decide(config(), tool("vercel__list_projects", { readOnlyHint: true })).level).toBe("allow");
	});

	it("lets exact rules beat globs, and specific globs beat broad ones", () => {
		const rules = { "*": "ask", "vercel__*": "deny", "vercel__get_*": "allow", vercel__deploy: "allow" };
		const c = config({ policy: { rules } });
		expect(decide(c, tool("vercel__deploy"))).toEqual({ level: "allow", reason: 'rule "vercel__deploy"', kind: "rule" });
		expect(decide(c, tool("vercel__get_logs", { readOnlyHint: true })).level).toBe("allow");
		expect(decide(c, tool("vercel__delete")).level).toBe("deny");
		expect(decide(c, tool("linear__list_issues", { readOnlyHint: true })).level).toBe("ask");
	});

	it("never lets a pattern unlock writes on a read-only server; only an exact rule can", () => {
		const c = config({ policy: { rules: { "vercel__*": "allow", "vercel__get_*": "ask", vercel__deploy: "allow" } } });
		// An allow pattern does not unlock them: they still ask the user, call by call.
		expect(decide(c, tool("vercel__update_firewall_config"))).toMatchObject({ level: "ask", kind: "read-only" });
		expect(decide(c, tool("vercel__get_secrets")).level).toBe("ask");
		expect(decide(c, tool("vercel__deploy")).level).toBe("allow");
		// Patterns still apply to tools the server marks read-only, and on other servers.
		expect(decide(c, tool("vercel__get_logs", { readOnlyHint: true })).level).toBe("ask");
		expect(decide(config({ policy: { rules: { "linear__*": "allow" } } }), tool("linear__delete_issue", { destructiveHint: true })).level).toBe("allow");
		// A deny pattern makes a read-only server stricter, never looser.
		expect(decide(config({ policy: { rules: { "vercel__*": "deny" } } }), tool("vercel__list_projects", { readOnlyHint: true })).level).toBe("deny");
	});

	it("uses a fixed default instead of annotations", () => {
		expect(decide(config({ policy: { default: "ask" } }), tool("linear__list_issues", { readOnlyHint: true })).level).toBe("ask");
	});
});
