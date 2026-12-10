import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport, StreamableHttpTransport } from "@plugboard/mcp";

/**
 * The daemon reacting to upstream servers while it runs: tool lists that change, progress, questions
 * asked in the agent's own window, resources, prompts, and tasks. One daemon in a temp home.
 */
const daemon = join(import.meta.dir, "..");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let env: Record<string, string>;
let base: string;
let token: string;
let stop: () => Promise<void>;

async function freePort(): Promise<number> {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	const port = probe.port as number;
	probe.stop(true);
	return port;
}

async function plug(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), ...args], { cwd: daemon, env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
	const response = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
	return (await response.json()) as T;
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await Bun.sleep(50);
	}
}

type Snapshot = { pending: { id: string; toolId: string; askedIn?: string }[]; questions: { id: string; server: string; mode: string; message: string; askedIn?: string }[] };
const waitingNow = () => api<Snapshot>("/api/approvals");
const text = (result: Awaited<ReturnType<McpClient["callTool"]>>) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

const catalogIds = async () => (await api<{ id: string }[]>("/api/catalog")).map((tool) => tool.id);

async function agent(options: Partial<ConstructorParameters<typeof McpClient>[0]> = {}): Promise<McpClient> {
	const client = new McpClient({ name: "live-agent", version: "1", negotiation: "auto", ...options });
	await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
	return client;
}

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-live-"));
	const port = await freePort();
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home, PLUG_NO_APP: "1" };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	// Short call timeout: hang gives up fast, and tick (slow, with progress) shows progress keeps a call alive.
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ port, servers: {}, approvals: { timeoutMs: 15_000 }, codemode: { callTimeoutMs: 1_500, callMaxMs: 4_000 } }));
	await plug("add", "old", "--", process.execPath, fixture, "legacy", "extras");
	await plug("add", "new", "--", process.execPath, fixture, "modern", "extras");
	// Calls that ask the user first.
	for (const id of ["old__echo_echo", "new__echo_echo"]) {
		const set = await plug("policy", "set", id, "ask");
		if (set.code !== 0) throw new Error(set.err);
	}
	process.env.PLUG_HOME = env.PLUG_HOME;
	process.env.PLUG_CONFIG = env.PLUG_CONFIG;
	process.env.PLUG_NO_APP = "1";
	const { startDaemon } = await import("../src/server/daemon.ts");
	const running = await startDaemon({ configPath: env.PLUG_CONFIG });
	base = `http://127.0.0.1:${running.port}`;
	token = running.token;
	stop = running.stop;
});

afterAll(async () => {
	await stop?.();
	await rm(home, { recursive: true, force: true });
});

describe("tool lists that change", () => {
	for (const server of ["old", "new"]) {
		it(`reloads ${server}'s tools when it says they changed`, async () => {
			await until(async () => ((await catalogIds()).includes(`${server}__grow`) ? true : undefined));
			const client = await agent();
			const result = await client.callTool("call", { tool: `${server}__grow`, args: { name: "fresh" } });
			expect(result.isError).toBeUndefined();
			// No refresh asked for: the server's notice alone brings the new tool in.
			await until(async () => ((await catalogIds()).includes(`${server}__fresh`) ? true : undefined), 3_000);
			await client.close();
		});
	}
});

describe("asking in the agent's window", () => {
	it("asks a 2026 client to approve, and runs the call when the user accepts", async () => {
		const asked: string[] = [];
		const client = await agent({
			onElicitation: async (request) => {
				asked.push(request.message);
				// Shown in the app too, marked as asked in the agent's window.
				const now = await waitingNow();
				expect(now.pending).toEqual([expect.objectContaining({ toolId: "old__echo_echo", askedIn: "live-agent" })]);
				return { action: "accept" };
			},
		});
		const result = await client.callTool("execute", { code: `return await tools.old.echo_echo({ text: "hi" });` });
		expect(text(result)).toContain("echo: hi");
		expect(asked).toHaveLength(1);
		expect(asked[0]).toContain("allow live-agent to run old__echo_echo");
		expect((await waitingNow()).pending).toEqual([]);
		await client.close();
	});

	it("blocks the call when the user declines in the agent's window", async () => {
		const client = await agent({ onElicitation: async () => ({ action: "decline" }) });
		const result = await client.callTool("call", { tool: "new__echo_echo", args: { text: "no" } });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("declined in the agent's window");
		await client.close();
	});

	it("takes the first answer: the app's, while the agent's window is still open", async () => {
		const client = await agent({
			onElicitation: async () => {
				const [approval] = (await waitingNow()).pending;
				await api(`/api/approvals/${approval?.id}`, { method: "POST", body: JSON.stringify({ answer: "once", channel: "app" }) });
				return { action: "decline" };
			},
		});
		const result = await client.callTool("execute", { code: `return await tools.old.echo_echo({ text: "app" });` });
		expect(text(result)).toContain("echo: app");
		await client.close();
	});

	it("leaves a request dismissed in the agent's window to the app", async () => {
		const client = await agent({ onElicitation: async () => ({ action: "cancel" }) });
		const pending = client.callTool("call", { tool: "old__echo_echo", args: { text: "later" } });
		// Still waiting, now without the agent's window.
		const approval = await until(async () => {
			const [first] = (await waitingNow()).pending;
			return first && first.askedIn === undefined ? first : undefined;
		});
		await api(`/api/approvals/${approval.id}`, { method: "POST", body: JSON.stringify({ answer: "once", channel: "app" }) });
		expect(text(await pending)).toContain("echo: later");
		await client.close();
	});

	it("leaves a client that can't ask to the app, as before", async () => {
		const client = await agent();
		const pending = client.callTool("call", { tool: "old__echo_echo", args: { text: "plain" } });
		const approval = await until(async () => (await waitingNow()).pending[0]);
		expect(approval.askedIn).toBeUndefined();
		await api(`/api/approvals/${approval.id}`, { method: "POST", body: JSON.stringify({ answer: "once", channel: "app" }) });
		expect(text(await pending)).toContain("echo: plain");
		await client.close();
	});

	it("refuses a retry whose pause it no longer has, without running anything", async () => {
		const client = await agent({ onElicitation: async () => ({ action: "accept" }) });
		const result = await client.request<{ content: { text: string }[]; isError?: boolean }>("tools/call", {
			name: "call",
			arguments: { tool: "add", args: {} },
			requestState: "made-up",
			inputResponses: {},
		});
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("Nothing ran again");
		await client.close();
	});
});

describe("asking a 2025 client through plug mcp", () => {
	const bridged = async (options: Partial<ConstructorParameters<typeof McpClient>[0]>) => {
		const client = new McpClient({ name: "old-agent", version: "1", negotiation: "legacy", ...options });
		await client.connect(new StdioTransport({ command: process.execPath, args: [join(daemon, "src", "main.ts"), "mcp"], env, cwd: daemon }));
		return client;
	};

	it("asks for approval with elicitation/create, then finishes the same script", async () => {
		const asked: string[] = [];
		const client = await bridged({
			onElicitation: async (request, context) => {
				asked.push(`${context.era}: ${request.message.split("\n")[0]}`);
				return { action: "accept" };
			},
		});
		expect(client.era).toBe("legacy");
		const result = await client.callTool("execute", { code: `const a = await tools.new.echo_echo({ text: "one" }); return a + " / " + (await tools.old.add({ a: 1, b: 1 })).sum;` });
		expect(text(result)).toContain("echo: one / 2");
		expect(asked).toEqual(["legacy: Plugboard: allow old-agent to run new__echo_echo?"]);
		await client.close();
	});

	it("passes an upstream server's question on the same way", async () => {
		const client = await bridged({ onElicitation: async () => ({ action: "decline" }) });
		const result = await client.callTool("call", { tool: "new__confirm", args: {} });
		expect(text(result)).toContain("answer: decline");
		await client.close();
	});

	it("leaves a 2025 client that can't ask on the plain relay", async () => {
		const client = await bridged({});
		const result = await client.callTool("call", { tool: "new__add", args: { a: 2, b: 3 } });
		expect(text(result)).toContain("5");
		await client.close();
	});
});

describe("questions from upstream servers", () => {
	for (const server of ["old", "new"]) {
		it(`passes ${server}'s question to the agent's window, and its answer back`, async () => {
			const asked: string[] = [];
			const client = await agent({
				onElicitation: async (request) => {
					asked.push(request.message);
					return { action: "accept", content: { ok: true } };
				},
			});
			const result = await client.callTool("call", { tool: `${server}__confirm`, args: {} });
			expect(text(result)).toContain('answer: accept {"ok":true}');
			expect(asked).toEqual([`${server} asks: Pay $5?`]);
			await client.close();
		});

		it(`shows ${server}'s question in the app when the agent can't ask`, async () => {
			const client = await agent();
			const pending = client.callTool("call", { tool: `${server}__confirm`, args: {} });
			const question = await until(async () => (await waitingNow()).questions[0]);
			expect(question).toMatchObject({ server, mode: "form", message: "Pay $5?" });
			// Fields it didn't ask for are dropped.
			await api(`/api/questions/${question.id}`, { method: "POST", body: JSON.stringify({ action: "accept", content: { ok: false, extra: "x" } }) });
			expect(text(await pending)).toContain('answer: accept {"ok":false}');
			await client.close();
		});
	}
});

describe("progress", () => {
	it("tells the agent how far a script got", async () => {
		const client = await agent();
		const seen: string[] = [];
		const result = await client.callTool("execute", { code: `await tools.new.add({ a: 1, b: 2 }); return await tools.old.add({ a: 3, b: 4 });` }, { onProgress: (progress) => seen.push(`${progress.progress} ${progress.message}`) });
		expect(text(result)).toContain("7");
		expect(seen).toEqual(["1 1 call done; last: new__add", "2 2 calls done; last: old__add"]);
		await client.close();
	});
});

describe("tasks", () => {
	it("follows a call the server runs as a task to its result", async () => {
		const client = await agent();
		const result = await client.callTool("call", { tool: "new__slow", args: {} });
		expect(text(result)).toContain("slow: done as a task");
		await client.close();
	});
});

describe("resources", () => {
	it("lists and reads servers' resources from a script", async () => {
		const client = await agent();
		const result = await client.callTool("execute", {
			code: `const { resources, templates } = await listResources("new");
const text = await readResource("old", "notes://a");
return { uris: resources.map((r) => r.server + " " + r.uri), templates: templates.map((t) => t.uriTemplate), text };`,
		});
		expect(result.isError).toBeUndefined();
		const value = JSON.parse(text(result).split("\n\n").slice(1).join("\n\n")) as { uris: string[]; templates: string[]; text: string };
		expect(value).toEqual({ uris: ["new notes://a", "new notes://b"], templates: ["notes://{name}"], text: "contents of notes://a" });
		await client.close();
	});

	it("lists every server's resources, and refuses a server it doesn't know", async () => {
		const client = await agent();
		const all = await client.callTool("execute", { code: `return (await listResources()).resources.map((r) => r.server).join(",");` });
		expect(text(all)).toContain("new,new,old,old");
		const unknown = await client.callTool("execute", { code: `return await readResource("nope", "notes://a");` });
		expect(unknown.isError).toBe(true);
		expect(text(unknown)).toContain("No server named nope");
		await client.close();
	});
});

describe("skills", () => {
	it("lists a server's skills, finds them in search, and loads one with its files from a script", async () => {
		const listed = await api<{ server: string; uri: string; verified: boolean; files: number }[]>("/api/skills");
		expect(listed).toMatchObject([{ server: "new", uri: "skill://note-taking/SKILL.md", verified: true, files: 2 }]);
		const client = await agent();
		const found = await client.callTool("search", { query: "write notes" });
		expect(text(found)).toContain("new skill://note-taking/SKILL.md");
		const result = await client.callTool("execute", {
			code: `const skill = await loadSkill("new", "skill://note-taking/SKILL.md");
const style = await readSkillFile("new", skill.uri, "references/STYLE.md");
return { name: skill.name, files: skill.files, note: skill.note, style, all: (await listSkills()).map((s) => s.server + " " + s.name) };`,
		});
		expect(result.isError).toBeUndefined();
		const value = JSON.parse(text(result).split("\n\n").slice(1).join("\n\n")) as { name: string; files: string[]; note: string; style: string; all: string[] };
		expect(value).toMatchObject({ name: "note-taking", files: ["references/"], style: "Short lines. No jargon.\n", all: ["new note-taking"] });
		expect(value.note).toContain("“new”");
		const elsewhere = await client.callTool("execute", { code: `return await loadSkill("old", "skill://note-taking/SKILL.md");` });
		expect(elsewhere.isError).toBe(true);
		await client.close();
	});
});

describe("events", () => {
	type Sub = { id: string; name: string; status: string; mode?: string; error?: string; created?: boolean };
	type Feed = { version: number; lastSeq: number; types: { server: string; name: string }[]; subscriptions: Sub[]; events: { seq: number; name: string; data: { tool: string }; subscription: string }[] };
	const follow = (name: string, args: Record<string, unknown> = {}) =>
		api<Sub>("/api/events/subscriptions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ server: "new", name, arguments: args }) });

	it("follows events by polling and by streaming, keeps each once, and stops what the server refuses", async () => {
		const feed = await api<Feed>("/api/events");
		expect(feed.types.filter((t) => t.server === "new").map((t) => t.name)).toEqual(["tool.added", "tool.hooked", "tool.secret", "tool.streamed"]);
		const polled = await follow("tool.added", { prefix: "ev-" });
		expect(polled).toMatchObject({ status: "following", mode: "poll", created: true });
		expect((await follow("tool.added", { prefix: "ev-" })).id).toBe(polled.id);
		expect(await follow("tool.streamed")).toMatchObject({ status: "following", mode: "push" });
		expect((await follow("tool.secret")).error).toContain("Forbidden");
		expect((await follow("tool.hooked")).error).toContain("webhook");

		const client = await agent();
		for (const name of ["ev-one", "other"]) await client.callTool("call", { tool: "new__grow", args: { name } });
		const got = await until(async () => {
			const events = (await api<Feed>(`/api/events?seq=${feed.lastSeq}`)).events;
			return events.some((e) => e.name === "tool.added") && events.filter((e) => e.name === "tool.streamed").length === 2 ? events : undefined;
		}, 10_000);
		expect(got.filter((e) => e.name === "tool.added").map((e) => e.data.tool)).toEqual(["ev-one"]);
		expect(got.filter((e) => e.name === "tool.streamed").map((e) => e.data.tool)).toEqual(["ev-one", "other"]);

		// Agents see the same, and follow events of their own.
		const result = await client.callTool("execute", {
			code: `const types = await listEvents("new");
const mine = await subscribeEvent("new", "tool.added", { prefix: "zz" });
const recent = await recentEvents({ server: "new", name: "tool.streamed" });
return { types: types.map((t) => t.name + ":" + t.subscriptions.length), mine: [mine.status, mine.created], recent: recent.map((e) => e.data.tool) };`,
		});
		expect(result.isError).toBeUndefined();
		const value = JSON.parse(text(result).split("\n\n").slice(1).join("\n\n")) as { types: string[]; mine: [string, boolean]; recent: string[] };
		expect(value).toEqual({ types: ["tool.added:1", "tool.hooked:1", "tool.secret:1", "tool.streamed:1"], mine: ["following", true], recent: ["other", "ev-one"] });

		// Off, then removed.
		const off = await api<Sub & { enabled: boolean }>(`/api/events/subscriptions/${polled.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
		expect(off.enabled).toBe(false);
		await api(`/api/events/subscriptions/${polled.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ remove: true }) });
		expect((await api<Feed>("/api/events")).subscriptions.some((s) => s.id === polled.id)).toBe(false);
		await client.close();
	}, 20_000);
});

describe("prompts", () => {
	it("offers the servers' prompts as Plugboard's, and fetches them", async () => {
		const client = await agent();
		const listed = await client.request<{ prompts: { name: string; description?: string; arguments?: { name: string; required?: boolean }[] }[] }>("prompts/list", {});
		const greet = listed.prompts.find((prompt) => prompt.name === "new__greet");
		expect(greet).toEqual({ name: "new__greet", description: "Greet someone. (from new)", arguments: [{ name: "who", required: true }] });
		expect(listed.prompts.map((prompt) => prompt.name)).toContain("old__greet");
		const got = await client.request<{ messages: { role: string; content: { text: string } }[] }>("prompts/get", { name: "old__greet", arguments: { who: "Ada" } });
		expect(got.messages[0]?.content.text).toBe("Say hello to Ada.");
		await client.close();
	});
});

describe("slow tools", () => {
	it("stops a call that reports progress forever at codemode.callMaxMs", async () => {
		const client = await agent();
		const started = Date.now();
		const result = await client.callTool("call", { tool: "new__forever", args: {} });
		expect(Date.now() - started).toBeLessThan(8_000);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("new__forever was still running after 4 seconds, so Plugboard stopped it");
		await client.close();
	});

	it("stops waiting on a call after codemode.callTimeoutMs, and says why", async () => {
		const client = await agent();
		const result = await client.callTool("call", { tool: "old__hang", args: {} });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("old__hang took longer than 2 seconds, so Plugboard stopped waiting");
		await client.close();
	});

	for (const server of ["old", "new"]) {
		it(`keeps waiting on ${server}'s slow call while it reports progress`, async () => {
			const client = await agent();
			const result = await client.callTool("execute", { code: `return await tools.${server}.tick({});` });
			expect(text(result)).toContain("tick: done");
			await client.close();
		});
	}
});

describe("the call tool", () => {
	it("refuses arguments that aren't an object instead of calling with none", async () => {
		const client = await agent();
		for (const args of [[1, 2], "x", 5]) {
			const result = await client.callTool("call", { tool: "new__add", args } as never);
			expect(result.isError).toBe(true);
			expect(text(result)).toContain("Not sent: args must be an object of new__add's arguments");
		}
		await client.close();
	});
});
