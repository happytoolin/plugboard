import { secretAccount, secretNames } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import { captureLoginEnv, loadEnvSnapshot, saveEnvSnapshot } from "../upstream/env.ts";
import { parseArgs } from "./args.ts";
import type { Context } from "./context.ts";
import { ago, emit } from "./output.ts";
import { refreshServer } from "./servers.ts";

interface Check {
	name: string;
	ok: boolean;
	detail: string;
}

/**
 * `plug doctor [--fix-env] [--offline]`: config, environment snapshot, vault, secrets each server
 * references, then a live connection to each enabled server (skipped with --offline).
 */
export async function doctorCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	const checks: Check[] = [];
	const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

	const { loadConfig } = await import("../config/file.ts");
	const loaded = await loadConfig(ctx.path);
	add("config", loaded.errors.length === 0, loaded.exists ? `${loaded.path}${loaded.errors.length ? `: ${loaded.errors.join("; ")}` : ""}` : `${loaded.path} (not created yet; plug add creates it)`);
	for (const warning of loaded.warnings) add("config", true, `warning: ${warning}`);

	if (args.booleans.has("fix-env")) await saveEnvSnapshot(await captureLoginEnv());
	const snapshot = await loadEnvSnapshot();
	if (!snapshot) add("environment", false, "no login-shell snapshot; run: plug doctor --fix-env");
	else {
		const PATH = snapshot.env.PATH ?? "";
		const found = ["npx", "uvx", "node", "bun", "docker"].filter((tool) => Bun.which(tool, { PATH }));
		add("environment", found.includes("npx") || found.includes("uvx"), `snapshot from ${snapshot.shell}, ${ago(Date.parse(snapshot.capturedAt))}; on PATH: ${found.join(", ") || "none of npx, uvx, node"}`);
	}

	try {
		const names = await vault().names();
		add("vault", true, `${names.length} entries; key in the login keychain (dev.plugboard)`);
	} catch (error) {
		add("vault", false, error instanceof Error ? error.message : String(error));
	}

	const servers = loaded.errors.length ? {} : loaded.config.servers;
	for (const [name, server] of Object.entries(servers)) {
		const values = server.kind === "http" ? [...Object.values(server.headers), server.clientId ?? "", server.clientSecret ?? ""] : Object.values(server.env);
		const missing: string[] = [];
		for (const secret of values.flatMap(secretNames)) if ((await vault().get(secretAccount(secret))) === undefined) missing.push(secret);
		if (missing.length) add(name, false, `missing secrets: ${missing.join(", ")} (plug secret set NAME)`);
	}

	if (!args.booleans.has("offline") && loaded.errors.length === 0) {
		const enabled = Object.entries(servers).filter(([, s]) => s.enabled).map(([name]) => name);
		const outcomes = await Promise.all(enabled.map((name) => refreshServer(ctx, name)));
		for (const outcome of outcomes) {
			const era = ctx.eraCache.get(outcome.server);
			add(outcome.server, outcome.ok, outcome.ok ? `${outcome.tools} tools, ${era?.era ?? "?"} ${era?.protocolVersion ?? ""}`.trim() : `${outcome.error}${outcome.hint ? ` (run: ${outcome.hint})` : ""}`);
		}
	}

	emit(ctx, () => checks.map((c) => `${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(16)} ${c.detail}`).join("\n"), checks);
	return checks.every((c) => c.ok) ? 0 : 1;
}
