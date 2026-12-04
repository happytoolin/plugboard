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

	it("once closed, denies what waits and what is asked afterwards", async () => {
		const { b, requested } = broker();
		const waiting = b.request(tool("vercel__deploy"), {}, readOnly, { client: "a" });
		const question = b.ask({ message: "Which region?", requestedSchema: { type: "object", properties: {} } }, { server: "vercel" });
		b.close("Plugboard stopped before anyone answered");
		expect(await waiting).toEqual({ approved: false, detail: "Plugboard stopped before anyone answered", channel: "cancelled" });
		expect(await question).toEqual({ action: "cancel" });
		// A script still running makes its next call: no prompt, no timer, a denial at once.
		expect(await b.request(tool("vercel__deploy"), {}, readOnly, { client: "a" })).toEqual({ approved: false, detail: "Plugboard stopped before anyone answered", channel: "cancelled" });
		expect(await b.ask({ message: "Which region?", requestedSchema: { type: "object", properties: {} } }, { server: "vercel" })).toEqual({ action: "cancel" });
		expect(requested.length).toBe(1);
		expect(b.snapshot()).toMatchObject({ pending: [], questions: [] });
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

describe("questions from upstream servers", () => {
	const form = { message: "Pay $5?", requestedSchema: { type: "object", properties: { ok: { type: "boolean" }, note: { type: "string" } } } };

	it("holds a question until the user answers, keeping only the fields it asked for", async () => {
		const { b } = broker();
		let pendingId = "";
		const answer = b.ask(form, { server: "shop", client: "claude-code", toolId: "shop__buy" }, undefined, (question) => (pendingId = question.id));
		const [question] = b.snapshot().questions;
		expect(question).toMatchObject({ id: pendingId, server: "shop", client: "claude-code", toolId: "shop__buy", mode: "form", message: "Pay $5?" });
		expect(b.answerQuestion(pendingId, { action: "accept", content: { ok: true, sneaky: "x", note: ["a"] } })).toBe(true);
		expect(await answer).toEqual({ action: "accept", content: { ok: true, note: ["a"] } });
		expect(b.snapshot().questions).toEqual([]);
		expect(b.answerQuestion(pendingId, { action: "decline" })).toBe(false);
	});

	it("shows a link's host on its own, and cancels on timeout or when the call goes away", async () => {
		const { b } = broker(30);
		const timedOut = b.ask({ mode: "url", message: "Sign in", url: "https://login.example.com/path?x=1" }, { server: "crm" });
		expect(b.snapshot().questions[0]).toMatchObject({ mode: "url", host: "login.example.com", url: "https://login.example.com/path?x=1" });
		expect(await timedOut).toEqual({ action: "cancel" });
		const controller = new AbortController();
		const gone = broker().b.ask(form, { server: "shop" }, controller.signal);
		controller.abort();
		expect(await gone).toEqual({ action: "cancel" });
	});

	it("records the agent window it was also asked in", async () => {
		const { b } = broker();
		void b.ask(form, { server: "shop", askedIn: "codex" });
		expect(b.snapshot().questions[0]?.askedIn).toBe("codex");
		b.cancelAll("stopping");
		expect(b.snapshot().questions).toEqual([]);
	});
});

describe("plug answer's form values", () => {
	it("types values by the form's fields and asks for required ones", async () => {
		const { formValues } = await import("../src/cli/approvals.ts");
		const schema = { type: "object", properties: { ok: { type: "boolean" }, count: { type: "integer" }, tags: { type: "array" }, note: { type: "string" } }, required: ["ok"] };
		expect(formValues(schema, ["ok=yes", "count=3", "tags=a, b", "note=x=y"])).toEqual({ ok: true, count: 3, tags: ["a", "b"], note: "x=y" });
		expect(() => formValues(schema, ["count=3"])).toThrow("Fill in ok");
		expect(() => formValues(schema, ["ok=maybe"])).toThrow("true or false");
		expect(() => formValues(schema, ["ok=true", "count=1.5"])).toThrow("whole number");
		expect(() => formValues(schema, ["ok=true", "nope=1"])).toThrow('no field "nope"');
	});
});
