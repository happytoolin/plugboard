import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StreamableHttpTransport } from "@plugboard/mcp";
import { type HostileHttp, startHostileHttp } from "./fixtures/hostile-http.ts";

/**
 * Badly behaved upstream servers (fixtures/hostile-server.mjs over stdio, fixtures/hostile-http.ts over
 * HTTP) against one daemon in a temp home, next to a well-behaved one. hostile-explore.test.ts tries
 * many more behaviours and prints what the agent sees (HOSTILE_EXPLORE=1).
 */
const fixture = join(import.meta.dir, "fixtures", "hostile-server.mjs");
const echo = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let base: string;
let token: string;
let stop: () => Promise<void>;
let http: HostileHttp;

async function freePort(): Promise<number> {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	const port = probe.port as number;
	probe.stop(true);
	return port;
}

const api = async <T>(path: string): Promise<T> => (await (await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } })).json()) as T;

async function agent(options: Partial<ConstructorParameters<typeof McpClient>[0]> = {}): Promise<McpClient> {
	const client = new McpClient({ name: "hostile-agent", version: "1", negotiation: "auto", ...options });
	await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
	return client;
}

const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await Bun.sleep(100);
	}
}

/** Runs `work` while calling the well-behaved server every 50 ms; returns the slowest of those calls. */
async function slowestOtherCall<T>(work: () => Promise<T>): Promise<{ value: T; slowestMs: number }> {
	const side = await agent();
	let done = false;
	let slowestMs = 0;
	const watcher = (async () => {
		while (!done) {
			const started = performance.now();
			await side.callTool("call", { tool: "good__add", args: { a: 1, b: 2 } });
			slowestMs = Math.max(slowestMs, performance.now() - started);
			await Bun.sleep(50);
		}
	})();
	try {
		return { value: await work(), slowestMs };
	} finally {
		done = true;
		await watcher;
		await side.close();
	}
}

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-hostile-"));
	http = startHostileHttp();
	const port = await freePort();
	process.env.PLUG_HOME = home;
	process.env.PLUG_CONFIG = join(home, "config.jsonc");
	process.env.HOME = home;
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: home } }));
	const hostile = (era: string, mode: string) => ({ command: process.execPath, args: [fixture, era, mode] });
	const servers = {
		good: { command: process.execPath, args: [echo, "legacy"] },
		hl: hostile("legacy", "ok"),
		hm: hostile("modern", "ok"),
		badschema: hostile("legacy", "bad_schema"),
		weird: hostile("legacy", "weird_schema"),
		http: { url: `${http.url}/mcp` },
		down: { url: `${http.url}/always500` },
		loopy: hostile("legacy", "cursor_loop"),
		dies: hostile("legacy", "die_on_start"),
	};
	await Bun.write(process.env.PLUG_CONFIG, JSON.stringify({ port, servers, approvals: { timeoutMs: 30_000 }, codemode: { callTimeoutMs: 5_000, callMaxMs: 8_000 } }));
	const { startDaemon } = await import("../src/server/daemon.ts");
	const running = await startDaemon({ configPath: process.env.PLUG_CONFIG });
	base = `http://127.0.0.1:${running.port}`;
	token = running.token;
	stop = running.stop;
	// The daemon loads every server's tools a second after it starts.
	await until(async () => {
		const ids = new Set((await api<{ id: string }[]>("/api/catalog")).map((tool) => tool.id));
		return ["good__add", "hl__ok", "hm__ok", "weird__ok", "http__ok"].every((id) => ids.has(id)) ? true : undefined;
	}, 20_000);
});

afterAll(async () => {
	await stop?.();
	http?.stop();
	await rm(home, { recursive: true, force: true });
});

describe("tool lists", () => {
	it("keeps a server's good tools when one of them is malformed", async () => {
		const ids = (await api<{ id: string }[]>("/api/catalog")).map((tool) => tool.id).filter((id) => id.startsWith("badschema__"));
		// no_schema (no inputSchema) and string_schema (a string) are left out; the rest stay usable.
		expect(ids).toEqual(["badschema__good"]);
	});

	it("cuts a tool description of megabytes in search and describe", async () => {
		const client = await agent();
		const described = text(await client.callTool("describe", { tools: ["weird__huge_description"] }));
		expect(described.length).toBeLessThan(10_000);
		expect(described).toContain("more characters)");
		const found = text(await client.callTool("search", { query: "huge description" }));
		expect(found.length).toBeLessThan(20_000);
		await client.close();
	});
});

describe("servers that die and prompts that repeat", () => {
	it("says a local server exited while starting, without its stderr", async () => {
		const client = await agent();
		const listed = await until(async () => {
			const servers = text(await client.callTool("search", { query: "" }));
			return /dies: UNAVAILABLE, the server exited with code 3 while starting/.test(servers) ? servers : undefined;
		});
		expect(listed).not.toContain("sk-live-DIE-SECRET");
		await client.close();
	});

	it("offers a prompt name once, though the server lists it twice", async () => {
		const client = await agent();
		const { prompts } = await client.request<{ prompts: { name: string }[] }>("prompts/list", {});
		const names = prompts.map((prompt) => prompt.name);
		expect(names.length).toBe(new Set(names).size);
		await client.close();
	});
});

describe("tool lists that fail", () => {
	it("tells agents why a server that connects has no tools, instead of 'search again shortly'", async () => {
		const client = await agent();
		const listed = await until(async () => {
			const servers = text(await client.callTool("search", { query: "" }));
			return /loopy: UNAVAILABLE, its tool list failed: .*duplicate cursor/.test(servers) ? servers : undefined;
		});
		expect(listed).not.toContain("loopy: tool list not loaded yet");
		await client.close();
	});
});

describe("results that lie", () => {
	it("drops content entries that are not blocks, and keeps the rest of the result", async () => {
		const client = await agent();
		for (const server of ["hl", "hm"]) {
			const result = await client.callTool("call", { tool: `${server}__unknown_blocks`, args: {} });
			expect(result.isError).toBeUndefined();
			expect(text(result)).toContain("the real text");
			// A block the agent's client would refuse (an unknown type, an image that is not base64) is named instead.
			expect(text(result)).toContain("[hologram content Plugboard could not pass on]");
			expect(text(result)).toContain("[image content Plugboard could not pass on]");
		}
		const scripted = await client.callTool("execute", { code: `const r = await tools.hl.unknown_blocks({}); return typeof r;` });
		expect(scripted.isError).toBeUndefined();
		await client.close();
	});

	it("refuses a result nested thousands of levels deep, without stalling other servers", async () => {
		const client = await agent();
		const { value: result, slowestMs } = await slowestOtherCall(() => client.callTool("call", { tool: "hl__structured_deep", args: {} }));
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("hl returned a result nested more than 256 levels deep");
		// Before: JSON.stringify overflowed the stack several times per call, about 1.3 s of a blocked event loop.
		expect(slowestMs).toBeLessThan(500);
		await client.close();
	});

	it("cuts an upstream error of megabytes before it reaches the agent", async () => {
		const client = await agent();
		const result = await client.callTool("call", { tool: "hm__error_huge", args: {} });
		expect(result.isError).toBe(true);
		expect(text(result).length).toBeLessThan(5_000);
		expect(text(result)).toStartWith("huge error EEE");
		expect(text(result)).toContain("more characters)");
		await client.close();
	});

	it("cuts a failed result of megabytes to the output budget", async () => {
		const client = await agent();
		const result = await client.callTool("call", { tool: "hl__iserror_huge", args: {} });
		expect(result.isError).toBe(true);
		// The default budget: 10,000 tokens of 4 characters.
		expect(text(result).length).toBeLessThan(41_000);
		expect(text(result)).toStartWith("failed: FFF");
		expect(text(result)).toContain("more characters)");
		await client.close();
	});
});

describe("questions with broken schemas", () => {
	for (const server of ["hl", "hm"]) {
		it(`answers ${server}'s form whose properties are not an object, without a crash`, async () => {
			const client = await agent({ onElicitation: async () => ({ action: "accept", content: { ok: true, constructor: "x" } }) });
			const result = await client.callTool("call", { tool: `${server}__elicit_bad_schema`, args: {} });
			expect(text(result)).not.toContain("is not an Object");
			// Nothing the form didn't list goes back to the server.
			expect(text(result)).toBe('answer: {"action":"accept"}');
			await client.close();
		});
	}
});

describe("questions by the dozen", () => {
	it("puts at most three of one call's questions in front of the user at once", async () => {
		let seen = 0;
		const client = await agent({
			onElicitation: async () => {
				seen++;
				await Bun.sleep(300);
				return { action: "accept", content: { ok: true } };
			},
		});
		const result = await client.callTool("call", { tool: "hl__elicit_loop", args: {} });
		expect(text(result)).toContain("loop answered");
		expect(seen).toBeLessThanOrEqual(3);
		await client.close();
	}, 20_000);
});

describe("questions that outlive their call", () => {
	it("takes a 2025 server's question back from the app once its call gives up", async () => {
		// The request timer waits while the user is asked; the call's hard limit (callMaxMs) still ends it.
		const questions = async () => (await api<{ questions: { server: string; message: string }[] }>("/api/approvals")).questions;
		const client = await agent();
		const pending = client.callTool("call", { tool: "hl__elicit_password", args: {} });
		await until(async () => ((await questions()).some((q) => q.message === "Your bank password?") ? true : undefined));
		const result = await pending;
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("hl__elicit_password was still running after 8 seconds");
		// Before: the question stayed in the app until approvals.timeoutMs, for a call no one waited on.
		await until(async () => ((await questions()).length === 0 ? true : undefined), 2_000);
		await client.close();
	}, 20_000);
});

describe("HTTP servers", () => {
	it("refuses a JSON body over the message cap instead of reading it whole", async () => {
		const client = await agent();
		const before = process.memoryUsage().rss;
		const result = await client.callTool("call", { tool: "http__huge_json", args: {} });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("exceeds 16777216 bytes");
		// Before: the 64 MB body was read and parsed whole (rss grew by about 390 MB).
		expect(process.memoryUsage().rss - before).toBeLessThan(150 * 1024 * 1024);
		expect(text(await client.callTool("call", { tool: "http__ok", args: {} }))).toBe("http ok");
		await client.close();
	});

	it("tells the agent an HTTP error's status, and keeps its body (which may hold secrets) for the user", async () => {
		const client = await agent();
		const failed = await client.callTool("call", { tool: "http__status500", args: {} });
		expect(failed.isError).toBe(true);
		expect(text(failed)).toContain("http answered HTTP 500 (a server error)");
		expect(text(failed)).not.toContain("AKIA-HTTP-SECRET");
		// A server that fails to connect: its status in search's server list, without the reply.
		const listed = await until(async () => {
			const servers = text(await client.callTool("search", { query: "" }));
			return servers.includes("down") && servers.includes("HTTP 500") ? servers : undefined;
		});
		expect(listed).not.toContain("hunter2");
		const status = await api<{ servers: { name: string; health?: { detail?: string } }[] }>("/api/status");
		expect(status.servers.find((server) => server.name === "down")?.health?.detail).toContain("hunter2");
		await client.close();
	});

	it("closes a response stream once its reply came, though the server leaves it open", async () => {
		const client = await agent();
		const before = http.openStreams();
		for (let i = 0; i < 10; i++) expect(text(await client.callTool("call", { tool: "http__sse_open_after_reply", args: {} }))).toBe("replied, stream left open");
		await until(async () => (http.openStreams() === before ? true : undefined), 3_000);
		await client.close();
	});
});

describe("what already holds", () => {
	for (const server of ["hl", "hm"]) {
		it(`${server}: garbage on stdout around a reply leaves the call working`, async () => {
			const client = await agent();
			expect(text(await client.callTool("call", { tool: `${server}__garbage_then_reply`, args: {} }))).toBe("survived garbage");
			await client.close();
		});

		it(`${server}: a crash mid-call fails that call only, the next call starts the server again, and stderr stays out`, async () => {
			const client = await agent();
			const crashed = await client.callTool("call", { tool: `${server}__exit_mid_call`, args: {} });
			expect(crashed.isError).toBe(true);
			expect(text(crashed)).not.toContain("sk-live");
			expect(text(await client.callTool("call", { tool: `${server}__ok`, args: {} }))).toBe("ok");
			await client.close();
		});
	}

	it("tells a modern server to stop a task when the agent gives up", async () => {
		const stats = async (client: McpClient) => JSON.parse(text(await client.callTool("call", { tool: "hm__stats", args: {} }))) as { taskCancels: number };
		const side = await agent();
		const before = (await stats(side)).taskCancels;
		const impatient = await agent({ requestTimeoutMs: 1_500 });
		await expect(impatient.callTool("call", { tool: "hm__task_forever", args: {} })).rejects.toThrow("timed out");
		await impatient.close();
		await until(async () => ((await stats(side)).taskCancels > before ? true : undefined), 5_000);
		await side.close();
	});
});
