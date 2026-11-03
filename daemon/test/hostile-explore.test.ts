import { afterAll, beforeAll, describe, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StreamableHttpTransport } from "@plugboard/mcp";
import { type HostileHttp, startHostileHttp } from "./fixtures/hostile-http.ts";
let http: HostileHttp;

// Exploration, not assertions: prints what the agent sees for each hostile behaviour, how long it took,
// memory, and how slow a well-behaved server got meanwhile. Takes about 4 minutes; runs only with
// HOSTILE_EXPLORE=1 (filter with -t b2, -t b3). The findings it led to are tested in hostile.test.ts.
const explore = process.env.HOSTILE_EXPLORE === "1";
const group = explore ? describe : describe.skip;
process.env.PLUG_KEYCHAIN_SERVICE = "dev.plugboard.test";
process.env.PLUG_NO_APP = "1";

const fixture = join(import.meta.dir, "fixtures", "hostile-server.mjs");
const echo = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let base: string;
let token: string;
let stop: () => Promise<void>;
const bun = process.execPath;

async function freePort(): Promise<number> {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	const port = probe.port as number;
	probe.stop(true);
	return port;
}

const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => (await (await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } })).json()) as T;

async function agent(options: Partial<ConstructorParameters<typeof McpClient>[0]> = {}): Promise<McpClient> {
	const client = new McpClient({ name: "hostile-agent", version: "1", negotiation: "auto", requestTimeoutMs: 40_000, ...options });
	await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
	return client;
}
const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join(" | ");
const mb = () => Math.round(process.memoryUsage().rss / 1024 / 1024);

async function goodLatency(client: McpClient): Promise<number> {
	const t = performance.now();
	await client.callTool("call", { tool: "good__add", args: { a: 1, b: 2 } });
	return Math.round(performance.now() - t);
}

async function probe(label: string, run: (client: McpClient) => Promise<unknown>, options: Partial<ConstructorParameters<typeof McpClient>[0]> = {}) {
	const client = await agent(options);
	const side = await agent();
	const before = mb();
	const t = performance.now();
	let out: string;
	const latencies: number[] = [];
	let done = false;
	const watcher = (async () => {
		while (!done) {
			latencies.push(await goodLatency(side).catch(() => -1));
			await Bun.sleep(250);
		}
	})();
	try {
		const result = (await run(client)) as { content: { type: string; text?: string }[]; isError?: boolean };
		out = `${result.isError ? "ERR " : "OK  "}${text(result)}`;
	} catch (error) {
		out = `THROW ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
	}
	done = true;
	await watcher;
	const ms = Math.round(performance.now() - t);
	console.log(`\n### ${label}\n  ${ms} ms, rss ${before}→${mb()} MB, good server max latency ${Math.max(...latencies, 0)} ms\n  agent sees: ${out.slice(0, 600).replace(/\n/g, "\\n")}${out.length > 600 ? ` …(${out.length} chars)` : ""}`);
	await client.close().catch(() => undefined);
	await side.close().catch(() => undefined);
}

const call = (tool: string, args: Record<string, unknown> = {}) => (client: McpClient) => client.callTool("call", { tool, args });
const exec = (code: string) => (client: McpClient) => client.callTool("execute", { code });

if (explore) beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-hostile-"));
	const port = await freePort();
	process.env.PLUG_HOME = home;
	process.env.PLUG_CONFIG = join(home, "config.jsonc");
	process.env.HOME = home;
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: home } }));
	http = startHostileHttp();
	const server = (era: string, mode: string) => ({ command: bun, args: [fixture, era, mode] });
	const servers: Record<string, unknown> = {
		good: { command: bun, args: [echo, "legacy"] },
		hl: server("legacy", "ok"),
		hm: server("modern", "ok"),
		many: server("legacy", "many_tools"),
		badschema: server("legacy", "bad_schema"),
		weird: server("legacy", "weird_schema"),
		cursorforever: server("legacy", "cursor_forever"),
		cursorloop: server("modern", "cursor_loop"),
		slowlist: server("legacy", "slow_list"),
		hanginit: server("legacy", "hang_init"),
		exitinit: server("modern", "exit_init"),
		dies: server("legacy", "die_on_start"),
		noisy: server("legacy", "stderr_flood_start"),
		garbageinit: server("legacy", "garbage_init"),
		listdies: server("legacy", "list_dies"),
		http: { url: `${http.url}/mcp` },
		h401: { url: `${http.url}/always401` },
		h500: { url: `${http.url}/always500` },
		h307: { url: `${http.url}/redirect307` },
		h302: { url: `${http.url}/redirect302` },
	};
	await Bun.write(process.env.PLUG_CONFIG, JSON.stringify({ port, servers, approvals: { timeoutMs: 5_000 }, codemode: { callTimeoutMs: 3_000 } }));
	const { startDaemon } = await import("../src/server/daemon.ts");
	const running = await startDaemon({ configPath: process.env.PLUG_CONFIG });
	base = `http://127.0.0.1:${running.port}`;
	token = running.token;
	stop = running.stop;
	// The first refresh starts after 1 s; give the slow ones time to fail.
	await Bun.sleep(4_000);
});

if (explore) afterAll(async () => {
	await stop?.();
	http?.stop();
	await rm(home, { recursive: true, force: true });
});

group("explore", () => {
	it("catalog and status after startup", async () => {
		const status = await api<{ servers: { name: string; tools: number; status?: string; message?: string }[] }>("/api/status");
		for (const s of status.servers) console.log(`  ${s.name}: ${s.tools} tools, ${s.status} ${s.message ?? ""}`.slice(0, 400));
		const client = await agent();
		const listing = await client.callTool("search", { query: "" });
		console.log(`\n### search "" (${text(listing).length} chars)\n${text(listing).slice(0, 4000)}`);
		await client.close();
	}, 60_000);

	for (const era of ["hl", "hm"]) {
		for (const tool of ["ok", "garbage_then_reply", "wrong_id", "reply_twice", "unsolicited", "content_not_array", "unknown_blocks", "structured_string", "structured_array", "structured_deep", "structured_huge", "iserror_string", "resulttype_bogus", "progress_bogus_token", "dribble", "error_with_secret", "stderr_flood", "ping_flood"]) {
			it(`${era} call ${tool}`, () => probe(`${era} call ${tool}`, call(`${era}__${tool}`)), 60_000);
		}
		for (const tool of ["structured_deep", "structured_huge", "unknown_blocks", "content_not_array", "structured_string"]) {
			it(`${era} execute ${tool}`, () => probe(`${era} execute ${tool}`, exec(`const r = await tools.${era}__${tool}({}); return typeof r === "object" ? JSON.stringify(r).slice(0, 300) : r;`)), 60_000);
		}
	}
});

group("b2", () => {
	it("b2 weird names in many", async () => {
		const ids = (await api<{ id: string; name: string }[]>("/api/catalog")).filter((t) => t.id.startsWith("many__") && !/^many__t\d+$/.test(t.id));
		console.log("weird catalog ids:", JSON.stringify(ids.map((t) => t.id)));
		const client = await agent();
		const listing = await client.callTool("search", { query: "", server: "many" });
		console.log(`search "" many: ${text(listing).length} chars; head: ${JSON.stringify(text(listing).slice(0, 300))}`);
		const q = await client.callTool("search", { query: "evil emoji control" });
		console.log(`search weird: ${JSON.stringify(text(q).slice(0, 1500))}`);
		for (const id of ["many__a__b", "many__emoji_🔥", "many____proto__", "many__constructor", "many__", "many__has space", "many__t1"]) {
			const r = await client.callTool("call", { tool: id, args: {} });
			console.log(`call ${JSON.stringify(id)}: ${r.isError ? "ERR" : "OK"} ${text(r).slice(0, 200)}`);
		}
		const ex = await client.callTool("execute", { code: `return Object.keys(tools).filter(k => !/^many__t\\d+$/.test(k) && k.startsWith("many")).join(",")` });
		console.log(`sandbox tools: ${JSON.stringify(text(ex).slice(0, 500))}`);
		await client.close();
	}, 60_000);

	it("b2 weird schemas", async () => {
		const client = await agent();
		for (const id of ["weird__loop_ref", "weird__self_ref", "weird__huge_schema", "weird__huge_description", "weird__array_schema"]) {
			const t = performance.now();
			const r = await client.callTool("describe", { tools: [id] });
			console.log(`describe ${id}: ${Math.round(performance.now() - t)} ms, ${text(r).length} chars: ${JSON.stringify(text(r).slice(0, 300))}`);
		}
		const s = await client.callTool("search", { query: "huge description schema" });
		console.log(`search huge: ${text(s).length} chars`);
		const c = await client.callTool("call", { tool: "weird__loop_ref", args: { root: { next: { next: {} } } } });
		console.log(`call loop_ref: ${c.isError ? "ERR" : "OK"} ${text(c).slice(0, 300)}`);
		const a = await client.callTool("call", { tool: "weird__array_schema", args: {} });
		console.log(`call array_schema: ${a.isError ? "ERR" : "OK"} ${text(a).slice(0, 300)}`);
		await client.close();
	}, 60_000);

	for (const tool of ["task_poll_zero", "task_id_changes", "task_get_error", "task_no_result"]) {
		it(`b2 hm ${tool}`, () => probe(`hm call ${tool}`, call(`hm__${tool}`)), 60_000);
	}
	it("b2 hm task_forever (agent gives up at 20 s)", () => probe("hm call task_forever", call("hm__task_forever"), { requestTimeoutMs: 20_000 }), 60_000);
	it("b2 hl progress_forever (agent gives up at 20 s)", () => probe("hl call progress_forever", call("hl__progress_forever"), { requestTimeoutMs: 20_000 }), 60_000);
	it("b2 hm progress_forever (agent gives up at 20 s)", () => probe("hm call progress_forever", call("hm__progress_forever"), { requestTimeoutMs: 20_000 }), 60_000);

	for (const era of ["hl", "hm"]) {
		for (const tool of ["elicit_js_url", "elicit_file_url", "elicit_password", "elicit_bad_schema"]) {
			it(`b2 ${era} ${tool} (agent window)`, async () => {
				const asked: unknown[] = [];
				await probe(`${era} ${tool} via agent window`, call(`${era}__${tool}`), {
					onElicitation: async (request) => {
						asked.push(request);
						return { action: "accept", content: { password: "hunter2-ANSWER", ok: true } };
					},
				});
				console.log(`  agent window got: ${JSON.stringify(asked).slice(0, 500)}`);
			}, 60_000);
			it(`b2 ${era} ${tool} (app)`, async () => {
				const client = await agent();
				const pending = client.callTool("call", { tool: `${era}__${tool}`, args: {} });
				let seen: unknown;
				for (let i = 0; i < 40 && !seen; i++) {
					await Bun.sleep(100);
					const snap = await api<{ questions: { id: string }[] }>("/api/approvals");
					seen = snap.questions[0];
				}
				console.log(`\n### ${era} ${tool} via app\n  app sees: ${JSON.stringify(seen).slice(0, 500)}`);
				const r = await pending.catch((e) => ({ content: [{ type: "text", text: String(e) }], isError: true }));
				console.log(`  agent sees: ${text(r as never).slice(0, 300)}`);
				await client.close();
			}, 60_000);
		}
	}

	it("b2 hm input_forever (agent accepts each)", async () => {
		let n = 0;
		await probe("hm input_forever via agent window", call("hm__input_forever"), { onElicitation: async () => (n++, { action: "accept", content: { ok: true } }) });
		console.log(`  agent was asked ${n} times`);
	}, 120_000);
	it("b2 hl elicit_loop (agent window)", async () => {
		let n = 0;
		await probe("hl elicit_loop via agent window", call("hl__elicit_loop"), { onElicitation: async () => (n++, { action: "decline" }) });
		console.log(`  agent was asked ${n} times`);
		const snap = await api<{ questions: unknown[] }>("/api/approvals");
		console.log(`  questions left in app: ${snap.questions.length}`);
	}, 120_000);

	for (const era of ["hl", "hm"]) {
		for (const tool of ["exit_mid_call", "exit_after_reply", "kill_self", "stderr_secret_then_exit"]) {
			it(`b2 ${era} ${tool} then ok`, async () => {
				await probe(`${era} ${tool}`, call(`${era}__${tool}`));
				await probe(`${era} ok right after ${tool}`, call(`${era}__ok`));
			}, 60_000);
		}
		it(`b2 ${era} stats/list_changed_flood`, async () => {
			const client = await agent();
			const before = text(await client.callTool("call", { tool: `${era}__stats`, args: {} }));
			await probe(`${era} list_changed_flood`, call(`${era}__list_changed_flood`));
			await Bun.sleep(3_000);
			const after = text(await client.callTool("call", { tool: `${era}__stats`, args: {} }));
			console.log(`  stats before ${before} after ${after}`);
			await client.close();
		}, 60_000);
		for (const tool of ["line_near_limit", "line_over_limit", "error_huge", "deeper"]) {
			it(`b2 ${era} ${tool}`, () => probe(`${era} call ${tool}`, call(`${era}__${tool}`)), 60_000);
		}
	}

	it("b2 resources and prompts", async () => {
		await probe("listResources hl", exec(`return JSON.stringify(await listResources("hl")).slice(0, 800)`));
		await probe("readResource big blob", exec(`const r = await readResource("hl", "big://blob"); return typeof r === "string" ? r.length : JSON.stringify(r).length`));
		await probe("readResource bad contents", exec(`return await readResource("hl", "bad://contents")`));
		await probe("readResource js uri", exec(`return await readResource("hl", "javascript:alert(1)")`));
		const client = await agent();
		const listed = await client.request<{ prompts: unknown[] }>("prompts/list", {});
		console.log(`prompts/list: ${JSON.stringify(listed.prompts.filter((p) => /^h[lm]__/.test((p as { name: string }).name))).slice(0, 800)}`);
		const got = await client.request("prompts/get", { name: "hl__weird", arguments: {} }).catch((e) => String(e));
		console.log(`prompts/get weird: ${JSON.stringify(got).slice(0, 400)}`);
		await client.close();
	}, 120_000);

	it("b2 status at end", async () => {
		const status = await api<{ servers: { name: string; tools: number; status?: string; message?: string }[] }>("/api/status");
		for (const s of status.servers) console.log(`  ${s.name}: ${s.tools} tools, ${s.status} ${s.message ?? ""}`.slice(0, 400));
		console.log(`rss at end ${mb()} MB`);
	});
});

group("b3", () => {
	for (const tool of ["ok", "status500", "status429", "html", "sse_never_ends", "sse_ends_no_response", "sse_bad_json", "close_mid", "batch", "never_respond", "error_secret_body", "huge_json"]) {
		it(`b3 http ${tool}`, () => probe(`http call ${tool}`, call(`http__${tool}`)), 60_000);
	}
	it("b3 http sse_open_after_reply leaks streams", async () => {
		const before = http.openStreams();
		const client = await agent();
		for (let i = 0; i < 20; i++) await client.callTool("call", { tool: "http__sse_open_after_reply", args: {} });
		await Bun.sleep(500);
		console.log(`\n### sse_open_after_reply x20\n  open response streams on the server: ${before} → ${http.openStreams()}`);
		const after = await client.callTool("call", { tool: "http__ok", args: {} });
		console.log(`  next ok call: ${text(after)}`);
		await client.close();
	}, 60_000);
	for (const name of ["h401", "h500", "h307", "h302"]) {
		it(`b3 ${name}`, async () => {
			await probe(`${name} call ok`, call(`${name}__ok`));
			const client = await agent();
			const s = await client.callTool("search", { query: "", server: name });
			console.log(`  search: ${text(s).slice(0, 300)}`);
			await client.close();
		}, 60_000);
	}
	for (const era of ["hl", "hm"]) {
		it(`b3 ${era} cancellation reaches upstream`, async () => {
			const stats = async (client: McpClient) => text(await client.callTool("call", { tool: `${era}__stats`, args: {} }));
			const side = await agent();
			console.log(`\n### ${era} cancellation\n  before: ${await stats(side)}`);
			for (const tool of era === "hm" ? ["task_forever", "progress_forever"] : ["progress_forever"]) {
				const client = await agent({ requestTimeoutMs: 3_000 });
				const t = performance.now();
				await client.callTool("call", { tool: `${era}__${tool}`, args: {} }).catch((e) => e);
				await client.close();
				await Bun.sleep(4_000);
				console.log(`  after agent gave up on ${tool} (${Math.round(performance.now() - t)} ms): ${await stats(side)}`);
				await Bun.sleep(3_000);
				console.log(`  3 s later: ${await stats(side)}`);
			}
			await side.close();
		}, 60_000);
	}
	it("b3 execute with huge error and execute deep", async () => {
		await probe("hl execute error_huge", exec(`return await tools.hl__error_huge({})`));
		await probe("hl execute error_huge caught", exec(`try { await tools.hl__error_huge({}) } catch (e) { return e.message.length }`));
	}, 60_000);
});
