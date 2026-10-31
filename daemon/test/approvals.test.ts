import { describe, expect, it } from "bun:test";
import type { CatalogTool } from "../src/catalog/types.ts";
import { ApprovalBroker } from "../src/policy/approvals.ts";
import type { Decision } from "../src/policy/policy.ts";

const tool = (id: string, annotations?: CatalogTool["annotations"]): CatalogTool => ({
	server: id.split("__")[0] as string,
	name: id.split("__")[1] as string,
	id,
	inputSchema: { type: "object" },
	hash: "h",
	...(annotations ? { annotations } : {}),
});

const readOnly: Decision = { level: "ask", reason: "vercel is read-only, and vercel__deploy is not marked read-only", kind: "read-only" };

function broker(timeoutMs = 60_000) {
	const always: string[] = [];
	const requested: string[] = [];
	const b = new ApprovalBroker({
		timeoutMs: () => timeoutMs,
		allowAlways: async (id) => void always.push(id),
		onRequest: (approval) => void requested.push(approval.id),
	});
	return { b, always, requested };
}

describe("approvals broker", () => {
	it("holds a call until the user answers, and the first answer wins", async () => {
		const { b, requested } = broker();
		const pending = b.request(tool("vercel__deploy"), { project: "web" }, readOnly, { client: "claude-code", script: "await tools.vercel__deploy({ project: 'web' })" });
		const [approval] = b.list();
		expect(approval).toMatchObject({ toolId: "vercel__deploy", server: "vercel", client: "claude-code", why: expect.stringContaining("read-only") });
		expect(approval?.args).toContain('"project": "web"');
		expect(approval?.script).toContain("vercel__deploy");
		expect(requested).toEqual([approval?.id as string]);
		expect(await b.answer(approval?.id as string, "once", "app")).toBe(true);
		expect(await pending).toEqual({ approved: true, detail: "approved in the Plugboard app", channel: "app" });
		expect(await b.answer(approval?.id as string, "deny", "cli")).toBe(false);
		expect(b.list()).toEqual([]);
	});

	it("denies on deny, on timeout, and when the call is cancelled", async () => {
		const { b } = broker();
		const declined = b.request(tool("vercel__deploy"), {}, readOnly, { client: "codex" });
		await b.answer(b.list()[0]?.id as string, "deny", "cli");
		expect(await declined).toMatchObject({ approved: false, detail: "declined with plug approve", channel: "cli" });

		const quick = broker(30).b;
		expect(await quick.request(tool("vercel__deploy"), {}, readOnly, { client: "codex" })).toMatchObject({ approved: false, channel: "timeout", detail: "no answer within 0 seconds" });

		const controller = new AbortController();
		const cancelled = b.request(tool("vercel__deploy"), {}, readOnly, { client: "codex" }, controller.signal);
		controller.abort();
		expect(await cancelled).toMatchObject({ approved: false, channel: "cancelled" });
		expect(b.list()).toEqual([]);
	});

	it("records 'always allow' for that exact tool", async () => {
		const { b, always } = broker();
		const pending = b.request(tool("linear__delete_issue", { destructiveHint: true }), { id: "ENG-1" }, { level: "ask", reason: "linear__delete_issue is marked destructive", kind: "destructive" }, { client: "pi" });
		const [approval] = b.list();
		expect(approval).toMatchObject({ destructive: true, why: "linear marks this tool as able to change or delete data." });
		await b.answer(approval?.id as string, "always", "app");
		expect((await pending).approved).toBe(true);
		expect(always).toEqual(["linear__delete_issue"]);
	});

	it("answers a long poll at once when behind, and as soon as something changes otherwise", async () => {
		const { b } = broker();
		const now = b.snapshot();
		expect((await b.wait(undefined, 1_000)).version).toBe(now.version);
		const waiting = b.wait(now.version, 5_000);
		expect(b.watched()).toBe(true);
		const call = b.request(tool("vercel__deploy"), {}, readOnly, { client: "codex" });
		const changed = await waiting;
		expect(changed.version).not.toBe(now.version);
		expect(changed.pending).toHaveLength(1);
		b.cancelAll("stopping");
		expect(await call).toMatchObject({ approved: false, detail: "stopping" });
	});

	it("cuts very long arguments", async () => {
		const { b } = broker();
		const call = b.request(tool("vercel__deploy"), { body: "x".repeat(10_000) }, readOnly, { client: "codex" });
		expect(b.list()[0]?.args.length).toBeLessThan(6_200);
		expect(b.list()[0]?.args).toContain("more characters");
		b.cancelAll("done");
		await call;
	});
});
