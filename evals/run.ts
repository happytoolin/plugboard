// Runs the tasks through Claude Code and Pi against Plugboard variants, and records what each run
// cost and where its tokens went.
//
//   bun evals/run.ts --harness claude --model sonnet --variant main=/path/to/daemon/src --reps 1 [--tasks a,b] [--out dir]
//   bun evals/run.ts --truth     # refresh ground truth only
//
// Each variant is a daemon source tree served as `plug mcp --standalone` over stdio, so it reads the
// real config, catalog, and secrets but runs the variant's code. Tasks are read-only.
import { getEncoding } from "js-tiktoken";
import { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { TASKS as OWN_TASKS, type Task } from "./tasks.ts";
import { TASKS as POPULAR_TASKS } from "./tasks-popular.ts";
import { TASKS as USE_TASKS } from "./tasks-use.ts";
import { TASKS as OPS_TASKS } from "./tasks-ops.ts";
import { TASKS as SLOW_TASKS } from "./tasks-slow.ts";
import { TASKS as SQL_TASKS } from "./tasks-sql.ts";

const enc = getEncoding("o200k_base");
const tok = (s: string) => enc.encode(s).length;

const argv = process.argv.slice(2);
const opt = (name: string, fallback?: string) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? argv[i + 1] : fallback;
};
const opts = (name: string) => argv.flatMap((a, i) => (a === `--${name}` ? [argv[i + 1] as string] : []));

const ROOT = "/tmp/pb-eval";
// --taskset popular: GitHub and docs servers, in the eval-only Plugboard at /tmp/pb-eval/iso.
// --taskset use: the same Plugboard, with and without approved improvements (tasks-use.ts).
// --taskset sql: a Postgres with made-up data and names that are easy to guess wrong (tasks-sql.ts; setup-ops.ts --crm).
// --taskset slow: the same server, with work that takes a minute (tasks-slow.ts).
// --taskset ops: made-up data that never changes (tasks-ops.ts); setup-ops.ts builds a Plugboard per variant.
const TASKSET = opt("taskset", "own") as string;
/** Task sets on made-up data: no truth to fetch, and nothing real to change. */
const MADE_UP = ["ops", "slow", "sql"].includes(TASKSET);
const POPULAR = TASKSET === "popular" || TASKSET === "use";
const TASKS = TASKSET === "sql" ? SQL_TASKS : TASKSET === "slow" ? SLOW_TASKS : TASKSET === "ops" ? OPS_TASKS : TASKSET === "use" ? USE_TASKS : POPULAR ? POPULAR_TASKS : OWN_TASKS;
const PLUG_ENV: Record<string, string> = POPULAR ? { PLUG_HOME: `${ROOT}/iso/home`, PLUG_CONFIG: join(import.meta.dir, "popular.config.jsonc"), PLUG_KEYCHAIN_SERVICE: "dev.plugboard.eval" } : {};
/** The same servers connected directly, for `native-*` variants (Claude Code's mcp-config form). */
const NATIVE_CONFIG = opt("native-config", join(import.meta.dir, "popular.native.json")) as string;
const nativeServers = (): Record<string, any> => JSON.parse(readFileSync(NATIVE_CONFIG, "utf8")).mcpServers;
/** Native servers read the GitHub token from the environment, never from a file. */
const tokenEnv = (): Record<string, string> => ({ GITHUB_TOKEN: Bun.spawnSync(["gh", "auth", "token"]).stdout.toString().trim() });
const MAIN_SRC = join(import.meta.dir, "..", "daemon", "src");
const BUN = Bun.which("bun") as string;
const out = opt("out", join(ROOT, "results", new Date().toISOString().replace(/[:.]/g, "-"))) as string;
mkdirSync(join(ROOT, "cwd"), { recursive: true });

export async function sh(cmd: string[], options: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {}) {
	const proc = Bun.spawn(cmd, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdin: options.stdin ? new TextEncoder().encode(options.stdin) : "ignore", stdout: "pipe", stderr: "pipe" });
	const timer = setTimeout(() => proc.kill(), options.timeoutMs ?? 600_000);
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	clearTimeout(timer);
	return { code: await proc.exited, stdout, stderr };
}

// ---- ground truth ----
const truthFile = join(ROOT, TASKSET === "use" ? "truth-use.json" : POPULAR ? "truth-popular.json" : "truth.json");
async function refreshTruth(): Promise<Record<string, unknown>> {
	const truth: Record<string, unknown> = {};
	await Promise.all(
		TASKS.map(async (task) => {
			const r = await sh([BUN, join(MAIN_SRC, "main.ts"), "--json", "run", "-"], { stdin: task.truth, timeoutMs: 120_000, env: PLUG_ENV });
			try {
				const parsed = JSON.parse(r.stdout);
				if (!parsed.ok) throw new Error(parsed.text);
				const body = parsed.text.slice(parsed.text.indexOf("\n\n") + 2);
				truth[task.id] = (() => {
					try {
						return JSON.parse(body);
					} catch {
						return body;
					}
				})();
			} catch {
				truth[task.id] = { error: (r.stdout + r.stderr).slice(0, 500) };
			}
		}),
	);
	writeFileSync(truthFile, JSON.stringify(truth, null, 2));
	return truth;
}

// ---- harnesses ----
export interface Call {
	tool: string;
	argTokens: number;
	resultTokens: number;
	error: boolean;
	/** The start of what a failed call said. */
	problem?: string;
	inner?: string; // for search/describe/call: what it asked for
}
export interface RunResult {
	harness: string;
	variant: string;
	task: string;
	rep: number;
	ok: boolean;
	answer: string;
	turns: number;
	inputTokens: number; // everything the model read, cached or not, summed over turns
	freshInput: number;
	cacheRead: number;
	outputTokens: number;
	costUsd: number;
	wallMs: number;
	calls: Call[];
	error?: string;
}

const PLUG_TOOLS = ["search", "describe", "execute", "call"];

/** How an agent starts Plugboard: `plug mcp` from a source tree, standalone unless it should reach a daemon. */
export interface PlugServer {
	command: string;
	args: string[];
	env?: Record<string, string>;
}

export function mcpServer(src: string, env: Record<string, string> = PLUG_ENV, standalone = true): PlugServer {
	return { command: BUN, args: [join(src, "main.ts"), "mcp", ...(standalone ? ["--standalone"] : [])], ...(Object.keys(env).length ? { env } : {}) };
}

/**
 * A Claude Code session as someone at a terminal has it: it stays open after an answer while a task runs in the
 * background, and Claude goes on when the task ends. Ends with the first answer that leaves none running.
 */
async function claudeSession(prompt: string, cmd: string[], options: { cwd: string; env?: Record<string, string> }) {
	const proc = Bun.spawn(cmd, { cwd: options.cwd, env: { ...process.env, CLAUDE_AUTO_BACKGROUND_TASKS: "1", ...options.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const timer = setTimeout(() => proc.kill(), 300_000);
	proc.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } })}\n`);
	proc.stdin.flush();
	const stderr = new Response(proc.stderr).text();
	const decoder = new TextDecoder();
	let stdout = "";
	let read = 0;
	let running = 0;
	for await (const chunk of proc.stdout) {
		stdout += decoder.decode(chunk, { stream: true });
		for (let end = stdout.indexOf("\n", read); end >= 0; read = end + 1, end = stdout.indexOf("\n", read)) {
			const line = stdout.slice(read, end);
			if (line.includes('"background_tasks_changed"')) running = (JSON.parse(line).tasks ?? []).length;
			if (line.startsWith('{"type":"result"') || line.includes('"type":"result"')) {
				// A task that ended just before this answer still gets a turn of its own.
				if (running === 0) setTimeout(() => running === 0 && proc.stdin.end(), 1_500);
			}
		}
	}
	clearTimeout(timer);
	return { code: await proc.exited, stdout, stderr: await stderr };
}

/** A variant is a daemon source tree, or `native-all` / `native-search` / `native-codemode`: the servers connected directly. */
const isNative = (src: string) => src.startsWith("native");

export type Run = Omit<RunResult, "ok" | "harness" | "variant" | "task" | "rep">;

export async function runClaude(task: Pick<Task, "prompt">, variant: string, src: string, model: string, file: string, server = mcpServer(src)): Promise<Run> {
	const config = `${file}.mcp.json`;
	const native = isNative(src);
	writeFileSync(config, native ? readFileSync(NATIVE_CONFIG) : JSON.stringify({ mcpServers: { plugboard: server } }));
	const started = Date.now();
	const r = await claudeSession(
		task.prompt,
		[
			"claude", "-p", "--input-format", "stream-json",
			"--output-format", "stream-json", "--verbose",
			"--strict-mcp-config", "--mcp-config", config,
			// Claude in Chrome connects on its own, whatever the MCP config says: an eval must not reach the user's browser.
			"--no-chrome",
			"--setting-sources", "",
			// native-search: Claude Code's ToolSearch defers the tools, as it does by default.
			"--tools", src === "native-search" ? "ToolSearch" : "",
			"--allowedTools", native ? Object.keys(nativeServers()).map((name) => `mcp__${name}`).join(",") : PLUG_TOOLS.map((t) => `mcp__plugboard__${t}`).join(","),
			"--model", model,
			"--max-budget-usd", "2",
		],
		{ cwd: join(ROOT, "cwd"), ...(native ? { env: tokenEnv() } : {}) },
	);
	writeFileSync(file, r.stdout + (r.stderr ? `\n//stderr ${r.stderr}` : ""));
	const events = r.stdout.split("\n").filter(Boolean).flatMap((l) => {
		try {
			return [JSON.parse(l)];
		} catch {
			return [];
		}
	});
	// Only the servers under test: anything else could act on the user's machine, and its definitions count as tokens.
	const allowed = native ? Object.keys(nativeServers()) : ["plugboard"];
	const foreign = ((events.find((e) => e.type === "system" && e.subtype === "init")?.tools ?? []) as string[]).filter((name) => name.startsWith("mcp__") && !allowed.some((server) => name.startsWith(`mcp__${server}__`)));
	if (foreign.length) throw new Error(`The agent had tools from outside the eval: ${foreign.slice(0, 5).join(", ")}`);
	const calls = new Map<string, Call>();
	const order: Call[] = [];
	let answer = "";
	const results: string[] = [];
	const usages: Record<string, number>[] = [];
	let fresh = 0, cacheRead = 0, cacheWrite = 0, output = 0, turns = 0, cost = 0;
	const seenMsg = new Set<string>();
	for (const e of events) {
		if (e.type === "assistant") {
			const m = e.message;
			if (m.id && !seenMsg.has(m.id)) {
				seenMsg.add(m.id);
				turns++;
				fresh += m.usage?.input_tokens ?? 0;
				cacheRead += m.usage?.cache_read_input_tokens ?? 0;
				cacheWrite += m.usage?.cache_creation_input_tokens ?? 0;
				output += m.usage?.output_tokens ?? 0;
			}
			for (const b of m.content ?? []) {
				if (b.type === "tool_use") {
					const c: Call = { tool: String(b.name).replace(/^mcp__plugboard__/, ""), argTokens: tok(JSON.stringify(b.input)), resultTokens: 0, error: false, inner: summarizeArgs(b.name, b.input) };
					calls.set(b.id, c);
					order.push(c);
				}
				if (b.type === "text") answer = b.text;
			}
		}
		if (e.type === "user") {
			for (const b of e.message?.content ?? []) {
				if (b.type !== "tool_result") continue;
				const c = calls.get(b.tool_use_id);
				if (!c) continue;
				const text = typeof b.content === "string" ? b.content : (b.content ?? []).map((x: any) => x.text ?? "").join("\n");
				c.resultTokens = tok(text);
				c.error = Boolean(b.is_error);
				if (c.error || text.startsWith("Script failed")) c.problem = text.slice(0, 400);
			}
		}
		if (e.type === "result") {
			cost = e.total_cost_usd ?? 0;
			// One result per answer: a session that went on after a background task has several, each with its own usage.
			if (typeof e.result === "string" && e.result) results.push(e.result);
			if (e.usage) usages.push(e.usage);
		}
	}
	if (results.length) answer = results.join("\n\n");
	if (usages.length) {
		// The results' usage is the authority when present.
		const sum = (key: string) => usages.reduce((n, usage) => n + (usage[key] ?? 0), 0);
		[fresh, cacheRead, cacheWrite, output] = [sum("input_tokens"), sum("cache_read_input_tokens"), sum("cache_creation_input_tokens"), sum("output_tokens")];
	}
	return { answer, turns, inputTokens: fresh + cacheRead + cacheWrite, freshInput: fresh + cacheWrite, cacheRead, outputTokens: output, costUsd: cost, wallMs: Date.now() - started, calls: order, ...(r.code !== 0 ? { error: r.stderr.slice(0, 500) } : {}) };
}

/** Pi reads its agent dir from PI_CODING_AGENT_DIR: one per variant and exposure, sharing the user's sign-ins. */
function piAgentDir(variant: string, src: string, exposure: string, server = mcpServer(src), dirName = `pi-${variant}-${exposure}`): string {
	const dir = join(ROOT, dirName);
	mkdirSync(dir, { recursive: true });
	const home = join(homedir(), ".pi", "agent");
	if (!existsSync(join(dir, "auth.json"))) symlinkSync(join(home, "auth.json"), join(dir, "auth.json"));
	for (const f of ["settings.json", "models-store.json"]) if (existsSync(join(home, f))) writeFileSync(join(dir, f), readFileSync(join(home, f)));
	// native-codemode, native-direct, native-deferred: the servers themselves, with Pi's exposure of that name.
	const servers = isNative(src)
		? Object.fromEntries(Object.entries(nativeServers()).map(([name, { type: _type, ...server }]) => [name, { ...server, ...(src === "native-codemode" ? {} : { exposure: src.slice("native-".length) }) }]))
		: { plugboard: { ...server, ...(exposure === "codemode" ? {} : { exposure }) } };
	writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
	return dir;
}

export async function runPi(task: Pick<Task, "prompt">, variant: string, src: string, model: string | undefined, exposure: string, file: string, server?: PlugServer, dirName?: string): Promise<Run> {
	// Per model as well: two models at once would otherwise write each other's server settings.
	const dir = piAgentDir(variant, src, exposure, server, dirName ?? `pi-${variant}-${exposure}${model ? `-${model.replace(/[^\w.-]+/g, "_")}` : ""}`);
	const started = Date.now();
	// No built-in tools: only Plugboard (pi's codemode tool, or the four tools directly).
	const r = await sh(["pi", "-p", "--mode", "json", "--no-session", "--no-context-files", "--no-skills", "--no-builtin-tools", ...(model ? ["--model", model] : []), task.prompt], { cwd: join(ROOT, "cwd"), env: { PI_CODING_AGENT_DIR: dir, ...(isNative(src) ? tokenEnv() : {}) } });
	writeFileSync(file, r.stdout + (r.stderr ? `\n//stderr ${r.stderr}` : ""));
	const msgs = r.stdout.split("\n").filter(Boolean).flatMap((l) => {
		try {
			const e = JSON.parse(l);
			return e.type === "message_end" ? [e.message] : [];
		} catch {
			return [];
		}
	});
	let fresh = 0, cacheRead = 0, cacheWrite = 0, output = 0, turns = 0, cost = 0, answer = "";
	const byId = new Map<string, Call>();
	const order: Call[] = [];
	for (const m of msgs) {
		if (m.role === "assistant") {
			turns++;
			fresh += m.usage?.input ?? 0;
			cacheRead += m.usage?.cacheRead ?? 0;
			cacheWrite += m.usage?.cacheWrite ?? 0;
			output += m.usage?.output ?? 0;
			cost += m.usage?.cost?.total ?? 0;
			for (const b of m.content ?? []) {
				if (b.type === "toolCall") {
					const name = String(b.name).replace(/^mcp__plugboard__/, "");
					const c: Call = { tool: name, argTokens: tok(JSON.stringify(b.arguments)), resultTokens: 0, error: false, inner: summarizeArgs(name, b.arguments) };
					byId.set(b.id, c);
					order.push(c);
				}
				if (b.type === "text" && b.text.trim()) answer = b.text;
			}
		}
		if (m.role === "toolResult") {
			const c = byId.get(m.toolCallId) ?? order.find((x) => x.resultTokens === 0);
			if (c) {
				const text = (m.content ?? []).map((x: any) => x.text ?? "").join("\n");
				c.resultTokens = tok(text);
				c.error = Boolean(m.isError);
				if (c.error || text.startsWith("Script failed")) c.problem = text.slice(0, 400);
			}
		}
	}
	return { answer, turns, inputTokens: fresh + cacheRead + cacheWrite, freshInput: fresh + cacheWrite, cacheRead, outputTokens: output, costUsd: cost, wallMs: Date.now() - started, calls: order, ...(r.code !== 0 ? { error: r.stderr.slice(0, 500) } : {}) };
}

/** Codex's own MCP servers and extras, switched off per run with -c (its config and login are left alone). */
function codexIsolation(): string[] {
	const config = readFileSync(join(homedir(), ".codex", "config.toml"), "utf8");
	const own = [...config.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm)].map((m) => m[1] as string);
	const extras = ["apps", "plugins", "browser_use", "browser_use_external", "computer_use", "image_generation", "multi_agent", "multi_agent_v2", "goals", "hooks", "in_app_browser", "plugin_discovery_prefetch"];
	return [...[...new Set(own)].flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]), ...extras.flatMap((f) => ["-c", `features.${f}=false`]), "-c", 'web_search="disabled"'];
}

const toml = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(toml).join(",")}]` : `{${Object.entries(value as object).map(([k, v]) => `${JSON.stringify(k)}=${toml(v)}`).join(",")}}`);

/** The servers for Codex as -c flags: Plugboard, or (native) the remote servers themselves. */
function codexServers(src: string, server = mcpServer(src)): string[] {
	const servers: Record<string, Record<string, unknown>> = isNative(src)
		? Object.fromEntries(
				Object.entries(nativeServers()).map(([name, { url, headers = {} }]) => {
					const { Authorization: auth, ...rest } = headers as Record<string, string>;
					return [name, { url, ...(auth ? { bearer_token_env_var: "GITHUB_TOKEN" } : {}), ...(Object.keys(rest).length ? { http_headers: rest } : {}) }];
				}),
			)
		: // Unattended, Codex refuses tools that may change something. On the made-up data nothing real can change.
			{ plugboard: { ...server, ...(MADE_UP ? { default_tools_approval_mode: "approve" } : {}) } };
	return Object.entries(servers).flatMap(([name, server]) => Object.entries(server).flatMap(([key, value]) => ["-c", `mcp_servers.${name.replaceAll("-", "_")}.${key}=${toml(value)}`]));
}

/** Codex keeps its shell (it has no switch for it), so both of its modes get the same hint to use MCP. */
export async function runCodex(task: Pick<Task, "prompt">, variant: string, src: string, model: string, file: string, server?: PlugServer): Promise<Run> {
	const started = Date.now();
	const r = await sh(["codex", "exec", "--json", "--skip-git-repo-check", "-s", "read-only", "-m", model, "-c", "model_reasoning_effort=low", ...codexIsolation(), ...codexServers(src, server), `${task.prompt}\n\n(The local workspace is empty: answer with the MCP tools connected to you.)`], {
		cwd: join(ROOT, "cwd"),
		...(isNative(src) ? { env: tokenEnv() } : {}),
	});
	writeFileSync(file, r.stdout + (r.stderr ? `\n//stderr ${r.stderr}` : ""));
	let answer = "", input = 0, cached = 0, output = 0;
	const calls: Call[] = [];
	for (const line of r.stdout.split("\n")) {
		let e: any;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (e.type === "item.completed" && e.item?.type === "mcp_tool_call") {
			const name = e.item.server === "plugboard" ? e.item.tool : `mcp__${e.item.server}__${e.item.tool}`;
			const text = (e.item.result?.content ?? []).map((x: any) => x.text ?? "").join("\n") || String(e.item.error?.message ?? "");
			calls.push({ tool: name, argTokens: tok(JSON.stringify(e.item.arguments ?? {})), resultTokens: tok(text), error: e.item.status === "failed" || Boolean(e.item.error), inner: summarizeArgs(name, e.item.arguments) });
		}
		if (e.type === "item.completed" && e.item?.type === "agent_message") answer = e.item.text;
		if (e.type === "turn.completed") {
			input += e.usage?.input_tokens ?? 0;
			cached += e.usage?.cached_input_tokens ?? 0;
			output += e.usage?.output_tokens ?? 0;
		}
	}
	// Codex reports one total per turn; each tool call is one more model request.
	return { answer, turns: calls.length + 1, inputTokens: input, freshInput: input - cached, cacheRead: cached, outputTokens: output, costUsd: 0, wallMs: Date.now() - started, calls, ...(r.code !== 0 ? { error: r.stderr.slice(0, 500) } : {}) };
}

export function summarizeArgs(name: string, input: any): string {
	const n = String(name).replace(/^mcp__plugboard__/, "");
	if (n === "search") return `q=${JSON.stringify(input?.query ?? "")}${input?.server ? ` s=${input.server}` : ""}`;
	if (n === "describe") return (input?.tools ?? []).join(",");
	if (n === "call") return String(input?.tool ?? "");
	if (n === "execute" || n === "codemode") return String(input?.code ?? "").slice(0, 120).replace(/\s+/g, " ");
	return "";
}

// ---- main ----
export async function pool<T>(items: (() => Promise<T>)[], n: number): Promise<T[]> {
	const results: T[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: n }, async () => {
			while (next < items.length) {
				const i = next++;
				results[i] = await (items[i] as () => Promise<T>)();
			}
		}),
	);
	return results;
}

if (import.meta.main) await main();

async function main() {
mkdirSync(out, { recursive: true });
if (argv.includes("--truth")) {
	console.log(JSON.stringify(await refreshTruth(), null, 2));
	process.exit(0);
}

const harness = opt("harness", "claude") as string;
const model = opt("model");
const exposure = opt("exposure", "codemode") as string;
const reps = Number(opt("reps", "1"));
const parallel = Number(opt("parallel", "4"));
const only = opt("tasks")?.split(",");
const variants = (opts("variant").length ? opts("variant") : [`main=${MAIN_SRC}`]).map((v) => v.split("=") as [string, string]);
const tasks = TASKS.filter((t) => !only || only.includes(t.id));
const truth: Record<string, unknown> = MADE_UP ? {} : existsSync(truthFile) && !argv.includes("--refresh") ? JSON.parse(readFileSync(truthFile, "utf8")) : await refreshTruth();

// Variants interleave (task, rep, then variant), so live data drifting during a batch hits all of them alike.
const jobs = tasks.flatMap((task) =>
	Array.from({ length: reps }, (_, rep) =>
		variants.map(([variant, spec]) => async (): Promise<RunResult> => {
			// src@dir: the tree, serving the Plugboard in dir (its config.jsonc, improvements.json, and home).
			// src@dir#a,b: with those code mode experiments on (daemon/src/codemode/try.ts).
			const [place, tried = ""] = spec.split("#") as [string, string | undefined];
			const [src, plugDir] = place.split("@") as [string, string | undefined];
			const server = plugDir ? mcpServer(src, { PLUG_HOME: join(plugDir, "home"), PLUG_CONFIG: join(plugDir, "config.jsonc"), PLUG_KEYCHAIN_SERVICE: "dev.plugboard.eval", ...(tried ? { PLUG_CODEMODE_TRY: tried } : {}) }) : undefined;
			const label = `${harness}${harness === "pi" ? `-${exposure}` : ""}-${variant}-${task.id}-${rep}`;
			const file = join(out, `${label}.jsonl`);
			const r =
				harness === "pi"
					? await runPi(task, variant, src, model, exposure, file, server)
					: harness === "codex"
						? await runCodex(task, variant, src, model ?? "gpt-6-luna", file, server)
						: await runClaude(task, variant, src, model ?? "sonnet", file, server);
			const ok = (() => {
				try {
					return task.check(r.answer, truth[task.id]);
				} catch {
					return false;
				}
			})();
			// No tokens at all: the provider failed (rate limit), not the agent.
			if (r.inputTokens === 0 && !r.error) r.error = "provider error (no tokens)";
			const result: RunResult = { harness: harness === "pi" ? `pi-${exposure}` : harness, variant, task: task.id, rep, ok, ...r };
			console.log(`${r.inputTokens === 0 ? "ERR " : ok ? "PASS" : "FAIL"} ${label}: ${r.turns} turns, ${r.inputTokens} in, ${r.outputTokens} out, $${r.costUsd.toFixed(3)}, ${r.calls.map((c) => `${c.tool}(${c.resultTokens})`).join(" ")}`);
			return result;
		}),
	).flat(),
);
const results = await pool(jobs, parallel);
writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
console.log(`\nwrote ${join(out, "results.json")}`);
}
