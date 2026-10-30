import { McpClient, StreamableHttpTransport } from "@plugboard/mcp";
import {
	adaptOAuthProvider,
	authorizeMcp,
	McpOAuthProvider,
	OAuthCallbackServer,
} from "@plugboard/mcp/oauth";
import { vaultOAuthStore } from "../secrets/oauth-store.ts";
import { isRemote, loadSpikeServers } from "./servers.ts";

/**
 * M0 spike: OAuth sign-in with stock pi-mcp, tokens in the vault, then
 * list tools over pi-mcp (2025-11-25 only).
 *
 *   plug spike auth <name> [--client-id ID] [--no-open]
 *
 * The callback listens on the planned daemon port (127.0.0.1:4777).
 */
export async function authSpike(argv: string[]): Promise<number> {
	const name = argv.find((a) => !a.startsWith("-"));
	const clientId = argv[argv.indexOf("--client-id") + 1];
	const open = !argv.includes("--no-open");
	const server = (await loadSpikeServers()).find((s) => s.name === name);
	if (!server || !isRemote(server)) {
		console.error(`Usage: plug spike auth <remote server name>. Unknown or stdio server: ${name}`);
		return 2;
	}

	const callback = await OAuthCallbackServer.listen({ port: 4777, path: "/oauth/callback", timeoutMs: 300_000 });
	try {
		const provider = new McpOAuthProvider({
			serverUrl: server.url,
			redirectUrl: callback.redirectUrl,
			clientMetadata: {
				client_name: "Plugboard",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			},
			clientId: argv.includes("--client-id") ? clientId : undefined,
			store: vaultOAuthStore(server.name),
			onRedirect: (url) => {
				console.log(`\nSign in to ${server.name} in your browser:\n${url.href}\n`);
				if (open) Bun.spawn(["open", url.href]);
			},
		});

		const first = await authorizeMcp(provider, { serverUrl: server.url });
		if (first === "REDIRECT") {
			const { code, iss } = await callback.waitForCallback(await provider.state(), "/oauth/callback");
			await authorizeMcp(provider, { serverUrl: server.url, authorizationCode: code, iss });
		}
		console.log(`Authorized ${server.name}. Tokens saved to the vault (oauth:${server.name}).`);

		const client = new McpClient({ name: "plugboard-spike", version: "0.0.0" });
		await client.connect(
			new StreamableHttpTransport({ url: server.url, headers: server.headers, authProvider: adaptOAuthProvider(provider) }),
		);
		const tools = await client.listTools();
		console.log(`${tools.length} tools via pi-mcp: ${tools.slice(0, 8).map((t) => t.name).join(", ")}${tools.length > 8 ? ", …" : ""}`);
		await client.close();
		return 0;
	} finally {
		await callback.close();
	}
}
