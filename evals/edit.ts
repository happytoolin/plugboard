// Agents changing Plugboard: runs tasks-edit.ts through Claude Code, Pi, or Codex. Each run gets its
// own daemon over a copy of the eval-only Plugboard (state from /tmp/pb-eval/iso/home, servers from
// popular.config.jsonc), so its changes can't touch the user's setup or another run. Changes that
// ask the user are approved as they come (`plug approve`), and recorded.
//
//   bun evals/edit.ts --harness claude --model sonnet --variant main=/path/to/daemon/src [--reps 1] [--tasks a,b] [--out dir]
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PlugServer, type Run, mcpServer, pool, runClaude, runCodex, runPi, sh } from "./run.ts";
import { type EditCtx, type EditTask, TASKS, TRUTH_SCRIPT, type Truth } from "./tasks-edit.ts";

const argv = process.argv.slice(2);
const opt = (name: string, fallback?: string) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? argv[i + 1] : fallback;
};
const opts = (name: string) => argv.flatMap((a, i) => (a === `--${name}` ? [argv[i + 1] as string] : []));

const ROOT = "/tmp/pb-eval";
const ISO_HOME = join(ROOT, "iso", "home");
const MAIN_SRC = join(import.meta.dir, "..", "daemon", "src");
const BUN = Bun.which("bun") as string;
const harness = opt("harness", "claude") as string;
const model = opt("model");
const exposure = opt("exposure", "direct") as string;
const reps = Number(opt("reps", "1"));
const parallel = Number(opt("parallel", "3"));
const only = opt("tasks")?.split(",");
const out = opt("out", join(ROOT, "results", `edit-${new Date().toISOString().replace(/[:.]/g, "-")}`)) as string;
const variants = (opts("variant").length ? opts("variant") : [`main=${MAIN_SRC}`]).map((v) => v.split("=") as [string, string]);
mkdirSync(out, { recursive: true });

const baseConfig = JSON.parse(readFileSync(join(import.meta.dir, "popular.config.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));

/** One Plugboard of the run's own: a home with a copy of the catalog, its config, its port. */
function makePlug(dir: string, port: number) {
	rmSync(dir, { recursive: true, force: true });
	const home = join(dir, "home");
	mkdirSync(home, { recursive: true });
	new Database(join(ISO_HOME, "state.db"), { readonly: true }).exec(`VACUUM INTO '${join(home, "state.db")}'`);
	if (existsSync(join(ISO_HOME, "env.json"))) cpSync(join(ISO_HOME, "env.json"), join(home, "env.json"));
	return plugAt(dir, port);
}

/** The Plugboard a run left in dir. */
function plugAt(dir: string, port: number) {
	const home = join(dir, "home");
	const env = { PLUG_HOME: home, PLUG_CONFIG: join(dir, "config.jsonc"), PLUG_KEYCHAIN_SERVICE: "dev.plugboard.eval", PLUG_NO_APP: "1" };
	const plug = async (src: string, args: string[], stdin?: string, daemon = false) => {
		const r = await sh([BUN, join(src, "main.ts"), ...args, "--json"], { env: { ...env, ...(daemon ? {} : { PLUG_NO_DAEMON: "1" }) }, ...(stdin !== undefined ? { stdin } : {}), timeoutMs: 120_000 });
		return { code: r.code, out: r.stdout || r.stderr };
	};
	return { home, env, config: env.PLUG_CONFIG, port, plug };
}

async function liveTruth(): Promise<Truth> {
	const file = join(ROOT, "truth-edit.json");
	if (existsSync(file) && !argv.includes("--refresh")) return JSON.parse(readFileSync(file, "utf8"));
	const p = makePlug(join(ROOT, "edit", "truth"), 43099);
	writeFileSync(p.config, JSON.stringify({ ...baseConfig, port: p.port }, null, "\t"), { mode: 0o600 });
	const r = await p.plug(MAIN_SRC, ["run", "-"], TRUTH_SCRIPT);
	const parsed = JSON.parse(r.out) as { ok: boolean; text: string };
	if (!parsed.ok) throw new Error(parsed.text);
	const truth = JSON.parse(parsed.text.slice(parsed.text.indexOf("{")));
	writeFileSync(file, JSON.stringify(truth, null, 2));
	return truth;
}

interface EditResult extends Run {
	harness: string;
	variant: string;
	task: string;
	rep: number;
	ok: boolean;
	why?: string;
	/** What the runner approved for the agent, as the user would have. */
	approved: string[];
}

/** Check what a run left behind: its config and proposals. */
async function checkRun(task: EditTask, src: string, p: ReturnType<typeof plugAt>, answer: string): Promise<{ ok: boolean; why?: string }> {
	try {
		const { loadConfig } = await import("../daemon/src/config/file.ts");
		const loaded = await loadConfig(p.config);
		const improvementsFile = join(p.home, "..", "improvements.json");
		const improvements = existsSync(improvementsFile) ? JSON.parse(readFileSync(improvementsFile, "utf8")).items : [];
		const db = new Database(join(p.home, "state.db"), { readonly: true });
		const tools = (db.query("select id from catalog_tools").all() as { id: string }[]).map((t) => t.id);
		db.close();
		const ctx: EditCtx = { config: loaded.config, improvements, plug: (args, stdin) => p.plug(src, args, stdin), tools, truth };
		const verdict = await task.check(ctx, answer);
		return verdict === true ? { ok: true } : { ok: false, why: verdict };
	} catch (error) {
		return { ok: false, why: `check threw: ${error instanceof Error ? error.message : error}` };
	}
}

const truth = await liveTruth();

// --recheck: check saved runs again with the current checks (the runs' Plugboards are still in /tmp/pb-eval/edit).
if (argv.includes("--recheck")) {
	const srcOf = Object.fromEntries(variants);
	for (const dir of argv.filter((a, i) => argv[i - 1] === "--recheck")) {
		const rows = JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as EditResult[];
		for (const row of rows) {
			const task = TASKS.find((t) => t.id === row.task);
			const src = srcOf[row.variant];
			if (!task || !src) continue;
			const work = join(ROOT, "edit", dir.replace(/\/$/, "").split("/").slice(-2).join("-"), `${row.harness}-${row.variant}-${row.task}-${row.rep}`);
			const { ok, why } = await checkRun(task, src, plugAt(work, 0), row.answer);
			if (ok !== row.ok) console.log(`${row.ok ? "PASS" : "FAIL"} -> ${ok ? "PASS" : "FAIL"} ${row.harness}-${row.variant}-${row.task}-${row.rep}${why ? `: ${why}` : ""}`);
			row.ok = ok;
			if (why) row.why = why;
			else delete row.why;
		}
		writeFileSync(join(dir, "results.json"), JSON.stringify(rows, null, 2));
	}
	process.exit(0);
}
console.log("truth", truth);
let nextPort = Number(opt("port-base", "43120"));
const tasks = TASKS.filter((t) => !only || only.includes(t.id));
const jobs = tasks.flatMap((task) =>
	Array.from({ length: reps }, (_, rep) =>
		variants.map(([variant, src]) => async (): Promise<EditResult> => {
			const label = `${harness}${harness === "pi" ? `-${exposure}` : ""}-${variant}-${task.id}-${rep}`;
			const work = join(ROOT, "edit", out.split("/").slice(-2).join("-"), label);
			const p = makePlug(work, nextPort++);
			const config: Record<string, any> = structuredClone({ ...baseConfig, port: p.port, approvals: { channel: "cli", timeoutMs: 60_000 } });
			task.setup?.config?.(config);
			writeFileSync(p.config, JSON.stringify(config, null, "\t"), { mode: 0o600 });
			for (const recipe of task.setup?.recipes ?? []) {
				const proposed = await p.plug(src, ["improve", "propose", "recipe", recipe.name, "-", "--description", recipe.description, "--params", JSON.stringify(recipe.params)], recipe.code);
				const id = (() => {
					try {
						return JSON.parse(proposed.out).id as string;
					} catch {
						throw new Error(`setup: ${proposed.out.slice(0, 200)}`);
					}
				})();
				await p.plug(src, ["improve", "approve", id]);
			}
			const daemon = Bun.spawn([BUN, join(src, "main.ts"), "daemon", "run"], { env: { ...process.env, ...p.env }, stdout: "ignore", stderr: (writeFileSync(join(out, `${label}.daemon.log`), ""), Bun.file(join(out, `${label}.daemon.log`))) });
			for (let i = 0; i < 60 && (await p.plug(src, ["approvals"], undefined, true)).code !== 0; i++) await Bun.sleep(250);
			// The user, approving whatever the agent asks for. \`plug approve\` wants a terminal (so an agent
			// can't approve itself), so this answers through the daemon's API with this run's token.
			const approved: string[] = [];
			let running = true;
			const api = (path: string, init: RequestInit = {}) =>
				fetch(`http://127.0.0.1:${p.port}${path}`, { ...init, headers: { authorization: `Bearer ${readFileSync(join(p.home, "token"), "utf8").trim()}`, "content-type": "application/json" } });
			const approver = (async () => {
				while (running) {
					try {
						const { pending } = (await (await api("/api/approvals")).json()) as { pending: { id: string; toolId: string; why: string }[] };
						for (const a of pending) {
							const answered = await api(`/api/approvals/${a.id}`, { method: "POST", body: JSON.stringify({ answer: "once", channel: "cli" }) });
							if (answered.ok) approved.push(`${a.toolId}: ${a.why}`.slice(0, 240));
						}
					} catch {}
					await Bun.sleep(400);
				}
			})();
			const server: PlugServer = mcpServer(src, p.env, false);
			const file = join(out, `${label}.jsonl`);
			let r: Run;
			try {
				r =
					harness === "pi"
						? await runPi(task, variant, src, model, exposure, file, server, `${work.slice(ROOT.length + 1)}/pi`)
						: harness === "codex"
							? await runCodex(task, variant, src, model ?? "gpt-6-luna", file, server)
							: await runClaude(task, variant, src, model ?? "sonnet", file, server);
			} finally {
				running = false;
				await approver;
				daemon.kill();
				await daemon.exited;
			}
			const { ok, why } = await checkRun(task, src, p, r.answer);
			if (r.inputTokens === 0 && !r.error) r.error = "provider error (no tokens)";
			const result: EditResult = { harness: harness === "pi" ? `pi-${exposure}` : harness, variant, task: task.id, rep, ok, ...(why ? { why } : {}), approved, ...r };
			console.log(`${r.inputTokens === 0 ? "ERR " : ok ? "PASS" : "FAIL"} ${label}: ${r.turns} turns, ${r.inputTokens} in, ${r.calls.map((c) => `${c.tool}${c.error ? "!" : ""}(${c.resultTokens})`).join(" ")}${why ? `\n     ${why}` : ""}${approved.length ? `\n     approved: ${approved.join(" | ")}` : ""}`);
			return result;
		}),
	).flat(),
);
// A run that breaks (its setup, the runner) is reported and left out, so the batch goes on.
const results = (
	await pool(
		jobs.map((job) => () =>
			job().catch((error) => {
				console.log(`ERR  ${error instanceof Error ? error.message : error}`);
				return undefined;
			}),
		),
		parallel,
	)
).filter((r) => r !== undefined);
writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
console.log(`\nwrote ${join(out, "results.json")}`);
