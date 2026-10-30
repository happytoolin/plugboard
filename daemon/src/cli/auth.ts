import { OAuthCallbackServer } from "@plugboard/mcp/oauth";
import type { ServerConfig } from "../config/types.ts";
import { SECRET_NAME, secretAccount, secretNames } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import { beginSignIn, completeSignIn } from "../upstream/sign-in.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { findDaemon } from "./daemon-client.ts";
import { emit } from "./output.ts";
import { type RefreshOutcome, refreshServer } from "./servers.ts";
import { c, hint, sym } from "./style.ts";

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

function openBrowser(url: string, open: boolean): void {
	console.error(`\n${c.bold("Sign in in your browser:")}\n${c.cyan(url)}\n`);
	if (open) Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
}

/**
 * `plug auth <name>`: OAuth sign-in in the browser. The redirect lands on 127.0.0.1:<port>: the
 * daemon handles it when it runs, otherwise this command listens there itself. Either way the URI
 * registered with the provider stays the same.
 */
export async function authCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["client-id"] });
	const [name] = args.positionals;
	if (!name) throw new UsageError("Usage: plug auth <name> [--client-id ID] [--no-open] [--logout]");
	const { config } = await ctx.config();
	const server = config.servers[name];
	if (!server) throw new UsageError(`No server named "${name}"`);
	if (server.kind !== "http") throw new UsageError(`${name} is a local server; it has no sign-in. Pass credentials with --env when adding it.`);

	if (args.booleans.has("logout")) {
		await vault().delete(`oauth:${name}`);
		emit(ctx, `${sym.ok()} Signed out of ${c.bold(name)}.`, { server: name, signedOut: true });
		return 0;
	}

	const clientId = flag(args, "client-id");
	const open = !args.booleans.has("no-open");
	const daemon = await findDaemon(ctx.path);
	let tools: number | undefined;
	let failure: string | undefined;

	if (daemon) {
		const started = await daemon.fetch("/api/auth/start", { method: "POST", body: JSON.stringify({ server: name, ...(clientId ? { clientId } : {}) }) });
		const body = (await started.json()) as { flowId?: string; startUrl?: string; authorizationUrl?: string; error?: string };
		if (!started.ok || !body.flowId || !body.authorizationUrl) throw new UsageError(body.error ?? `Sign-in failed (HTTP ${started.status})`);
		// Plugboard's own page first: it shows where the user is going, then links to the provider.
		openBrowser(body.startUrl ?? body.authorizationUrl, open);
		const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
		for (;;) {
			if (Date.now() > deadline) throw new UsageError("Timed out waiting for the browser sign-in");
			await Bun.sleep(1_000);
			const flow = (await (await daemon.fetch(`/api/auth/flows/${body.flowId}`)).json()) as { status?: string; error?: string; tools?: number };
			if (flow.status === "pending" || flow.status === "exchanging") continue;
			if (flow.status !== "done") failure = flow.error ?? "sign-in failed";
			tools = flow.tools;
			break;
		}
	} else {
		let callback: OAuthCallbackServer;
		try {
			callback = await OAuthCallbackServer.listen({ port: config.port, path: "/oauth/callback", timeoutMs: SIGN_IN_TIMEOUT_MS });
		} catch (error) {
			throw new UsageError(`Cannot listen on 127.0.0.1:${config.port} for the sign-in redirect (${error instanceof Error ? error.message : error}). Is another sign-in running?`);
		}
		try {
			const signIn = await beginSignIn(ctx, name, clientId);
			openBrowser(signIn.authorizationUrl.href, open);
			const { code, iss } = await callback.waitForCallback(signIn.state, "/oauth/callback");
			const outcome = await completeSignIn(ctx, signIn, { code, ...(iss ? { iss } : {}) });
			tools = outcome.tools;
			if (!outcome.ok) failure = `signed in, but loading tools failed: ${outcome.error}`;
		} finally {
			await callback.close();
		}
	}

	if (failure) throw new UsageError(`${name}: ${failure}`);
	emit(ctx, `${sym.ok()} Signed in to ${c.bold(name)}.${tools !== undefined ? c.dim(` ${tools} tools loaded.`) : ""}`, { server: name, signedIn: true, tools });
	return 0;
}

/** Read a line without echoing it (terminal), or all of stdin (pipe). */
async function readSecretInput(prompt: string): Promise<string> {
	if (!process.stdin.isTTY) return (await Bun.stdin.text()).replace(/\r?\n$/, "");
	process.stderr.write(prompt);
	process.stdin.setRawMode(true);
	process.stdin.resume();
	return new Promise((resolve, reject) => {
		let value = "";
		const done = (finish: () => void) => {
			process.stdin.setRawMode(false);
			process.stdin.pause();
			process.stdin.off("data", onData);
			process.stderr.write("\n");
			finish();
		};
		const onData = (chunk: Buffer) => {
			for (const char of chunk.toString("utf8")) {
				if (char === "\r" || char === "\n") return done(() => resolve(value));
				if (char === "\u0003") return done(() => reject(new UsageError("Cancelled")));
				if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
				else value += char;
			}
		};
		process.stdin.on("data", onData);
	});
}

export async function secretCommand(ctx: Context, argv: string[]): Promise<number> {
	const [action, name] = parseArgs(argv).positionals;
	if (action === "ls" || action === "list") {
		const names = (await vault().names()).filter((n) => n.startsWith("secret:")).map((n) => n.slice("secret:".length));
		emit(ctx, names.length ? names.map((n) => `${c.dim(sym.bullet)} ${n}`).join("\n") : `No secrets. ${hint("plug secret set NAME")}`, names);
		return 0;
	}
	if ((action !== "set" && action !== "rm") || !name) {
		throw new UsageError("Usage: plug secret set NAME   (reads the value from a prompt or stdin)\n       plug secret rm NAME\n       plug secret ls");
	}
	if (!SECRET_NAME.test(name)) throw new UsageError(`Invalid secret name "${name}": use letters, digits, ".", "_" and "-"`);
	if (action === "rm") {
		await vault().delete(secretAccount(name));
		emit(ctx, `${sym.ok()} Deleted ${c.bold(name)}.`, { deleted: name });
		return 0;
	}
	const value = await readSecretInput(`Value for ${name} (hidden): `);
	if (!value) throw new UsageError("Empty value; nothing saved");
	await vault().set(secretAccount(name), value);
	// Servers that use it can connect now: load their tools at once instead of at the next refresh.
	const { config } = await ctx.config();
	const users = Object.entries(config.servers)
		.filter(([, server]) => server.enabled && referencedSecrets(server).includes(name))
		.map(([server]) => server);
	const reloaded = users.length ? await reloadServers(ctx, users) : [];
	const lines = [`${sym.ok()} Saved ${c.bold(name)}.${users.length ? "" : ` ${c.dim(`Use it in the config as \${secret:${name}}.`)}`}`];
	for (const outcome of reloaded) {
		lines.push(
			outcome.ok
				? `  ${sym.ok()} ${c.bold(outcome.server)}: ${outcome.tools} tools`
				: `  ${sym.fail()} ${c.bold(outcome.server)}: ${c.red(outcome.error ?? "failed")}${outcome.hint ? c.dim(`  ${sym.arrow} ${outcome.hint}`) : ""}`,
		);
	}
	emit(ctx, lines.join("\n"), { saved: name, reloaded });
	return 0;
}

function referencedSecrets(server: ServerConfig): string[] {
	const values = server.kind === "http" ? [server.url, ...Object.values(server.headers), server.clientId ?? "", server.clientSecret ?? ""] : Object.values(server.env);
	return values.flatMap(secretNames);
}

/** Reconnect servers with fresh credentials: through the daemon when it runs (it holds the connections), else here. */
async function reloadServers(ctx: Context, servers: string[]): Promise<RefreshOutcome[]> {
	const daemon = await findDaemon(ctx.path);
	if (daemon) {
		const response = await daemon.fetch("/api/refresh", { method: "POST", body: JSON.stringify({ servers, reset: true }), signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
		if (response?.ok) return (await response.json()) as RefreshOutcome[];
	}
	return Promise.all(servers.map((server) => refreshServer(ctx, server)));
}
