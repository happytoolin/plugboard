import type { McpOAuthState, McpOAuthStateStore } from "@plugboard/mcp/oauth";
import { vault } from "./vault.ts";

/** OAuth state for one server (client registration, tokens, PKCE verifier) as one vault entry. */
export function vaultOAuthStore(server: string): McpOAuthStateStore {
	const name = `oauth:${server}`;
	return {
		async load() {
			const raw = await vault().get(name);
			return raw ? (JSON.parse(raw) as McpOAuthState) : undefined;
		},
		async save(state) {
			await vault().set(name, JSON.stringify(state));
		},
	};
}

export async function readAccessToken(server: string): Promise<string | undefined> {
	const state = await vaultOAuthStore(server).load();
	return state?.tokens?.access_token;
}
