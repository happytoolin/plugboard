import { authorizeMcp, McpOAuthProvider, OAuthCallbackServer } from "@plugboard/mcp/oauth";
import { setServerField } from "../config/file.ts";
import { vaultOAuthStore } from "../secrets/oauth-store.ts";
import { SECRET_NAME, secretAccount } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import { oauthClientMetadata } from "../upstream/connection.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import { type Context, oauthRedirectUrl } from "./context.ts";
import { emit } from "./output.ts";
import { refreshServer } from "./servers.ts";

/**
 * `plug auth <name>`: OAuth sign-in in the browser. The redirect lands on 127.0.0.1:<port>, the
 * daemon's port, so the URI registered with the server stays the same for every later refresh.
 */
export async function authCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["client-id"] });
	const [name] = args.positionals;
	if (!name) throw new UsageError("Usage: plug auth <name> [--client-id ID] [--no-open] [--logout]");
	const { config, path } = await ctx.config();
	const server = config.servers[name];
	if (!server) throw new UsageError(`No server named "${name}"`);
	if (server.kind !== "http") throw new UsageError(`${name} is a local server; it has no sign-in. Pass credentials with --env when adding it.`);

	if (args.booleans.has("logout")) {
		await vault().delete(`oauth:${name}`);
		emit(ctx, `Signed out of ${name}.`, { server: name, signedOut: true });
		return 0;
	}

	const clientIdFlag = flag(args, "client-id");
	let callback: OAuthCallbackServer;
	try {
		callback = await OAuthCallbackServer.listen({ port: config.port, path: "/oauth/callback", timeoutMs: 300_000 });
	} catch (error) {
		throw new UsageError(`Cannot listen on 127.0.0.1:${config.port} for the sign-in redirect (${error instanceof Error ? error.message : error}). Is the daemon or another sign-in running?`);
	}
	try {
		const clientId = clientIdFlag ?? (server.clientId ? await ctx.resolver.resolve(server.clientId) : undefined);
		const provider = new McpOAuthProvider({
			serverUrl: server.url,
			redirectUrl: oauthRedirectUrl(config.port),
			clientMetadata: oauthClientMetadata(),
			...(clientId ? { clientId } : {}),
			...(server.clientSecret ? { clientSecret: await ctx.resolver.resolve(server.clientSecret) } : {}),
			store: vaultOAuthStore(name),
			onRedirect: (url) => {
				console.error(`\nSign in to ${name} in your browser:\n${url.href}\n`);
				if (!args.booleans.has("no-open")) Bun.spawn(["open", url.href], { stdout: "ignore", stderr: "ignore" });
			},
		});
		const first = await authorizeMcp(provider, { serverUrl: server.url, skipRefresh: true });
		if (first === "REDIRECT") {
			const { code, iss } = await callback.waitForCallback(await provider.state(), "/oauth/callback");
			await authorizeMcp(provider, { serverUrl: server.url, authorizationCode: code, ...(iss ? { iss } : {}) });
		}
	} finally {
		await callback.close();
	}

	let loaded = await ctx.config();
	if (server.auth !== "oauth") loaded = await setServerField(path, name, "auth", "oauth");
	if (clientIdFlag && clientIdFlag !== server.clientId) loaded = await setServerField(path, name, "clientId", clientIdFlag);
	ctx.reloadConfig(loaded);
	const outcome = await refreshServer(ctx, name);
	emit(
		ctx,
		`Signed in to ${name}.${outcome.ok ? ` ${outcome.tools} tools loaded.` : ` Loading tools failed: ${outcome.error}`}`,
		{ server: name, signedIn: true, refresh: outcome },
	);
	return outcome.ok ? 0 : 1;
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
		emit(ctx, names.length ? names.join("\n") : "No secrets. Add one: plug secret set NAME", names);
		return 0;
	}
	if ((action !== "set" && action !== "rm") || !name) {
		throw new UsageError("Usage: plug secret set NAME   (reads the value from a prompt or stdin)\n       plug secret rm NAME\n       plug secret ls");
	}
	if (!SECRET_NAME.test(name)) throw new UsageError(`Invalid secret name "${name}": use letters, digits, ".", "_" and "-"`);
	if (action === "rm") {
		await vault().delete(secretAccount(name));
		emit(ctx, `Deleted ${name}.`, { deleted: name });
		return 0;
	}
	const value = await readSecretInput(`Value for ${name} (hidden): `);
	if (!value) throw new UsageError("Empty value; nothing saved");
	await vault().set(secretAccount(name), value);
	emit(ctx, `Saved ${name}. Use it in the config as \${secret:${name}}.`, { saved: name });
	return 0;
}
