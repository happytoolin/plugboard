import { authorizeMcp, McpOAuthProvider } from "@plugboard/mcp/oauth";
import type { Context } from "../cli/context.ts";
import { oauthRedirectUrl } from "../cli/context.ts";
import { type RefreshOutcome, refreshServer } from "../cli/servers.ts";
import { setServerField } from "../config/file.ts";
import { vaultOAuthStore } from "../secrets/oauth-store.ts";
import { oauthClientMetadata } from "./connection.ts";

/**
 * OAuth sign-in, shared by `plug auth` (no daemon) and the daemon's /api/auth routes. The redirect
 * always lands on 127.0.0.1:<port>/oauth/callback, so the URI registered with each provider stays the
 * same whichever process handles it.
 */
export interface SignIn {
	server: string;
	/** The server URL with references resolved; the code exchange must use the same one. */
	serverUrl: string;
	provider: McpOAuthProvider;
	/** The provider's authorization URL to open in the browser. */
	authorizationUrl: URL;
	/** OAuth `state`, fresh for each sign-in; the callback must carry it. */
	state: string;
	clientIdFlag?: string;
}

export async function beginSignIn(ctx: Context, name: string, clientIdFlag?: string): Promise<SignIn> {
	const { config } = await ctx.config();
	const server = config.servers[name];
	if (!server) throw new Error(`No server named "${name}"`);
	if (server.kind !== "http") throw new Error(`${name} is a local server; it has no sign-in`);
	const serverUrl = await ctx.resolver.resolve(server.url);
	const clientId = clientIdFlag ?? (server.clientId ? await ctx.resolver.resolve(server.clientId) : undefined);
	const redirectUrl = oauthRedirectUrl(config.port);
	const store = vaultOAuthStore(name);
	// The provider reuses a stored `state` and PKCE verifier. Two sign-ins would then share them, and
	// the older browser tab's callback could complete (or break) the newer one. Start each one clean.
	const stored = await store.load();
	// A client registered for another redirect URI (Plugboard's port changed) would be refused: register again.
	const registered = (stored?.clientInformation as { redirect_uris?: unknown } | undefined)?.redirect_uris;
	const otherRedirect = !clientId && Array.isArray(registered) && registered.length > 0 && !registered.includes(redirectUrl);
	if (stored && (stored.oauthState !== undefined || stored.codeVerifier !== undefined || otherRedirect)) {
		const { oauthState: _state, codeVerifier: _verifier, ...rest } = stored;
		if (otherRedirect) delete rest.clientInformation;
		await store.save(rest);
	}
	let authorizationUrl: URL | undefined;
	const provider = new McpOAuthProvider({
		serverUrl,
		redirectUrl,
		clientMetadata: oauthClientMetadata(),
		...(clientId ? { clientId } : {}),
		...(server.clientSecret ? { clientSecret: await ctx.resolver.resolve(server.clientSecret) } : {}),
		store,
		onRedirect: (url) => {
			authorizationUrl = url;
		},
	});
	// Always a fresh sign-in: the user asked for one, and a refresh would keep an old, narrower grant.
	await authorizeMcp(provider, { serverUrl, skipRefresh: true });
	if (!authorizationUrl) throw new Error(`${name} did not ask for a browser sign-in`);
	return { server: name, serverUrl, provider, authorizationUrl, state: await provider.state(), ...(clientIdFlag ? { clientIdFlag } : {}) };
}

/** Exchange the code, record `auth: "oauth"` (and a --client-id) in the config, and reload the tools. */
export async function completeSignIn(ctx: Context, signIn: SignIn, callback: { code: string; iss?: string }): Promise<RefreshOutcome> {
	const { config, path } = await ctx.config();
	const server = config.servers[signIn.server];
	if (server?.kind !== "http") throw new Error(`Server ${signIn.server} is gone`);
	await authorizeMcp(signIn.provider, { serverUrl: signIn.serverUrl, authorizationCode: callback.code, ...(callback.iss ? { iss: callback.iss } : {}) });
	let loaded = await ctx.config();
	if (server.auth !== "oauth") loaded = await setServerField(path, signIn.server, "auth", "oauth");
	if (signIn.clientIdFlag && signIn.clientIdFlag !== server.clientId) loaded = await setServerField(path, signIn.server, "clientId", signIn.clientIdFlag);
	ctx.reloadConfig(loaded);
	await (await ctx.pool()).get(signIn.server)?.reset();
	return refreshServer(ctx, signIn.server);
}
