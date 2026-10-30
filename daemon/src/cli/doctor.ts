import { secretAccount, secretNames } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import { captureLoginEnv, loadEnvSnapshot, saveEnvSnapshot } from "../upstream/env.ts";
import { parseArgs } from "./args.ts";
import type { Context } from "./context.ts";
import { findDaemon } from "./daemon-client.ts";
import { ago, emit } from "./output.ts";
import { refreshServer } from "./servers.ts";
import { c, duration, hint, padEnd, plural, spinner, sym, terminalWidth, truncate } from "./style.ts";

interface Check {
	group: "setup" | "servers";
	name: string;
	ok: boolean;
	/** Not a failure, but worth knowing (an unsigned server, a config warning). */
	warn?: boolean;
	detail: string;
	/** What to run to fix it. */
	fix?: string;
}

/**
 * `plug doctor [--fix-env] [--offline]`: config, environment snapshot, vault, daemon, secrets each
 * server references, then a live connection to each enabled server (skipped with --offline).
 */
export async function doctorCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	const checks: Check[] = [];
	const add = (check: Omit<Check, "group">, group: Check["group"] = "setup") => checks.push({ group, ...check });

	const { loadConfig } = await import("../config/file.ts");
	const loaded = await loadConfig(ctx.path);
	add({
		name: "config",
		ok: loaded.errors.length === 0,
		detail: loaded.exists ? `${loaded.path}${loaded.errors.length ? `: ${loaded.errors.join("; ")}` : ""}` : `${loaded.path} (not created yet)`,
		...(loaded.exists ? {} : { fix: "plug add <name> <url>" }),
	});
	for (const warning of loaded.warnings) add({ name: "config", ok: true, warn: true, detail: warning });

	if (args.booleans.has("fix-env")) await saveEnvSnapshot(await captureLoginEnv());
	const snapshot = await loadEnvSnapshot();
	if (!snapshot) add({ name: "environment", ok: false, detail: "no login-shell snapshot for local servers", fix: "plug doctor --fix-env" });
	else {
		const PATH = snapshot.env.PATH ?? "";
		const found = ["npx", "uvx", "node", "bun", "docker"].filter((tool) => Bun.which(tool, { PATH }));
		add({
			name: "environment",
			ok: found.includes("npx") || found.includes("uvx"),
			detail: `${snapshot.shell} snapshot from ${ago(Date.parse(snapshot.capturedAt))} · ${found.join(", ") || "none of npx, uvx, node"} on PATH`,
			...(found.length ? {} : { fix: "plug doctor --fix-env" }),
		});
	}

	try {
		const names = await vault().names();
		add({ name: "vault", ok: true, detail: `${plural(names.length, "entry", "entries")} · key in the login keychain` });
	} catch (error) {
		add({ name: "vault", ok: false, detail: error instanceof Error ? error.message : String(error) });
	}

	const daemon = await findDaemon(ctx.path);
	add(
		daemon
			? { name: "daemon", ok: true, detail: `running at ${daemon.base}/mcp` }
			: { name: "daemon", ok: true, warn: true, detail: "not running: each agent connects on its own", fix: "plug daemon install" },
	);

	const servers = loaded.errors.length ? {} : loaded.config.servers;
	const missingSecrets = new Set<string>();
	for (const [name, server] of Object.entries(servers)) {
		const values = server.kind === "http" ? [...Object.values(server.headers), server.clientId ?? "", server.clientSecret ?? ""] : Object.values(server.env);
		const missing: string[] = [];
		for (const secret of values.flatMap(secretNames)) if ((await vault().get(secretAccount(secret))) === undefined) missing.push(secret);
		if (missing.length) {
			missingSecrets.add(name);
			add({ name, ok: false, detail: `missing ${plural(missing.length, "secret")}: ${missing.join(", ")}`, fix: `plug secret set ${missing[0]}` }, "servers");
		}
	}

	let tookUs = 0;
	if (!args.booleans.has("offline") && loaded.errors.length === 0) {
		const enabled = Object.entries(servers).filter(([name, s]) => s.enabled && !missingSecrets.has(name)).map(([name]) => name);
		const started = performance.now();
		const stop = ctx.json ? () => undefined : spinner(`Connecting to ${plural(enabled.length, "server")}…`);
		const outcomes = await Promise.all(enabled.map((name) => refreshServer(ctx, name))).finally(stop);
		tookUs = (performance.now() - started) * 1000;
		for (const outcome of outcomes) {
			const era = ctx.eraCache.get(outcome.server);
			if (outcome.ok) {
				add({ name: outcome.server, ok: true, detail: `${plural(outcome.tools ?? 0, "tool")} · ${era?.protocolVersion ?? "?"}${era?.era === "legacy" ? " legacy" : ""}` }, "servers");
			} else {
				const needsAuth = outcome.hint?.startsWith("plug auth");
				add(
					{ name: outcome.server, ok: false, ...(needsAuth ? { warn: true } : {}), detail: needsAuth ? "needs sign-in" : (outcome.error ?? "failed"), ...(outcome.hint ? { fix: outcome.hint } : {}) },
					"servers",
				);
			}
		}
	}
	for (const [name, server] of Object.entries(servers)) if (!server.enabled) add({ name, ok: true, warn: true, detail: "turned off" }, "servers");

	emit(ctx, () => render(checks, tookUs, args.booleans.has("offline")), checks);
	return checks.every((check) => check.ok || check.warn) ? 0 : 1;
}

function render(checks: Check[], tookUs: number, offline: boolean): string {
	const columns = terminalWidth();
	const width = Math.max(...checks.map((check) => check.name.length));
	const line = (check: Check) => {
		const mark = check.ok && !check.warn ? sym.ok() : check.warn ? sym.warn() : sym.fail();
		const detail = check.ok && !check.warn ? c.dim(check.detail) : check.warn ? c.yellow(check.detail) : c.red(check.detail);
		const text = `  ${mark} ${padEnd(check.name, width)}  ${detail}${check.fix ? `  ${c.dim(`${sym.arrow} ${check.fix}`)}` : ""}`;
		return columns ? truncate(text, columns) : text;
	};
	const setup = checks.filter((check) => check.group === "setup");
	const servers = checks.filter((check) => check.group === "servers");
	const sections = [`${c.bold("Setup")}\n${setup.map(line).join("\n")}`];
	if (servers.length) {
		const note = offline ? "offline: secrets only" : tookUs ? `connected in ${duration(tookUs)}` : "";
		sections.push(`${c.bold("Servers")}${note ? `  ${c.dim(note)}` : ""}\n${servers.map(line).join("\n")}`);
	}
	const failed = checks.filter((check) => !check.ok && !check.warn).length;
	const warned = checks.filter((check) => check.warn).length;
	const summary = failed
		? c.red(`${sym.fail()} ${plural(failed, "problem")}${warned ? c.dim(` · ${warned} to look at`) : ""}`)
		: warned
			? `${sym.ok()} ${c.green("No problems")}${c.dim(` · ${warned} to look at`)}`
			: `${sym.ok()} ${c.green("All good")}`;
	return `${sections.join("\n\n")}\n\n${summary}${failed || warned ? `\n${hint("plug trace --errors   shows what failed, step by step")}` : ""}`;
}
