import type { Catalog } from "../catalog/catalog.ts";
import type { ServerConfig } from "../config/types.ts";
import { offPattern } from "../policy/policy.ts";
import { vaultOAuthStore } from "../secrets/oauth-store.ts";
import { secretAccount, secretNames } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import type { Health } from "./connection.ts";

/**
 * One answer to "can this server be used right now, and if not, what fixes it", shared by what agents
 * see (search), what people see (plug ls, the app), and the daemon's API. It combines the live health
 * of the connection (when a process has one) with what is known without connecting: missing secrets,
 * no OAuth tokens, or an access token that expired with nothing to refresh it.
 */
export type ServerStatusKind =
	| "connected" // connected now
	| "ready" // not connected, tools known, nothing known to be wrong
	| "not-loaded" // nothing known to be wrong, but no tool list yet
	| "needs-auth" // never signed in
	| "auth-expired" // signed in once, but the sign-in no longer works
	| "needs-secret" // a ${secret:…} it uses is not set
	| "error" // the last connection attempt failed
	| "disabled";

export interface ServerStatus {
	name: string;
	status: ServerStatusKind;
	/** Can tools on this server be called now (as far as anyone knows)? */
	usable: boolean;
	/** What is wrong, in a few words. */
	message?: string;
	/** The command that fixes it, for the user. */
	fix?: string;
	/** Tools in the catalog, and how many of them the user turned off. */
	tools: number;
	toolsOff: number;
	fetchedAt?: number;
	readOnly: boolean;
	note?: string;
	health?: Health;
	oauth?: OAuthInfo;
	missingSecrets: string[];
}

export interface OAuthInfo {
	signedIn: boolean;
	/** A refresh token is stored, so an expired access token renews without the user. */
	refreshable: boolean;
	expiresAt?: number;
}

export async function oauthInfo(server: string): Promise<OAuthInfo> {
	const state = await vaultOAuthStore(server).load();
	const tokens = state?.tokens;
	return {
		signedIn: Boolean(tokens?.access_token),
		refreshable: Boolean(tokens?.refresh_token),
		...(state?.tokensExpireAt !== undefined ? { expiresAt: state.tokensExpireAt } : {}),
	};
}

export async function missingSecrets(server: ServerConfig): Promise<string[]> {
	const values = server.kind === "http" ? [server.url, ...Object.values(server.headers), server.clientId ?? "", server.clientSecret ?? ""] : Object.values(server.env);
	const missing: string[] = [];
	for (const secret of new Set(values.flatMap(secretNames))) if ((await vault().get(secretAccount(secret))) === undefined) missing.push(secret);
	return missing;
}

export async function serverStatus(name: string, server: ServerConfig, catalog: Catalog, health?: Health, now = Date.now()): Promise<ServerStatus> {
	const info = catalog.servers().find((s) => s.server === name);
	const toolsOff = server.disabledTools.length ? catalog.tools(name).filter((tool) => offPattern(server.disabledTools, tool) !== undefined).length : 0;
	const base = {
		name,
		tools: info?.toolCount ?? 0,
		toolsOff,
		...(info?.fetchedAt ? { fetchedAt: info.fetchedAt } : {}),
		readOnly: server.readOnly,
		...(server.note ? { note: server.note } : {}),
		...(health ? { health } : {}),
	};
	if (!server.enabled) return { ...base, status: "disabled", usable: false, message: "turned off", missingSecrets: [] };
	const missing = await missingSecrets(server);
	const oauth = server.kind === "http" ? await oauthInfo(name) : undefined;
	const withAuth = { ...base, ...(oauth ? { oauth } : {}), missingSecrets: missing };
	if (missing.length) {
		return { ...withAuth, status: "needs-secret", usable: false, message: `missing ${missing.length === 1 ? "secret" : "secrets"} ${missing.join(", ")}`, fix: `plug secret set ${missing[0]}` };
	}
	const expired = Boolean(oauth?.signedIn && !oauth.refreshable && oauth.expiresAt !== undefined && oauth.expiresAt <= now);
	if (health?.state === "needs-auth" || expired || (server.kind === "http" && server.auth === "oauth" && !oauth?.signedIn)) {
		if (!oauth?.signedIn) return { ...withAuth, status: "needs-auth", usable: false, message: "not signed in", fix: `plug auth ${name}` };
		const message = oauth.refreshable ? "the server turned down the sign-in" : "the sign-in expired";
		return { ...withAuth, status: "auth-expired", usable: false, message, fix: `plug auth ${name}` };
	}
	if (health?.state === "error") return { ...withAuth, status: "error", usable: false, message: health.message ?? "the last connection failed" };
	// It connects, but its tool list fails (a cursor that loops, a crash, a timeout): nothing to call.
	if (health?.listError && base.tools === 0) return { ...withAuth, status: "error", usable: false, message: `its tool list failed: ${health.listError}` };
	if (health?.state === "ok") return { ...withAuth, status: "connected", usable: true };
	if (base.tools > 0) return { ...withAuth, status: "ready", usable: true };
	return { ...withAuth, status: "not-loaded", usable: true, message: health?.state === "connecting" ? "connecting" : "tool list not loaded yet" };
}

export async function serverStatuses(servers: Record<string, ServerConfig>, catalog: Catalog, health: (name: string) => Health | undefined = () => undefined): Promise<ServerStatus[]> {
	return Promise.all(Object.entries(servers).map(([name, server]) => serverStatus(name, server, catalog, health(name))));
}

/** For agents: one line per enabled server, saying what works and what the user must do otherwise. */
export function describeForAgents(statuses: ServerStatus[]): string {
	const lines = statuses
		.filter((s) => s.status !== "disabled")
		.map((s) => {
			const what = s.usable
				? s.status === "not-loaded"
					? "tool list not loaded yet; search again shortly"
					: `${s.tools - s.toolsOff} tools${s.toolsOff ? ` (the user turned ${s.toolsOff} off)` : ""}`
				: `UNAVAILABLE, ${s.message}${s.fix ? `. The user can fix it with: ${s.fix}` : ""}${s.tools ? ` (${s.tools} tools known, but calls will fail)` : ""}`;
			const readOnly = s.readOnly ? ". Read-only: only tools the server marks read-only can run" : "";
			return `- ${s.name}: ${what}${readOnly}${s.note ? `. Note from the user: ${s.note}` : ""}`;
		});
	return lines.join("\n");
}

/** A short tag for search results from a server that cannot be used now. */
export function unavailableTag(status: ServerStatus | undefined): string | undefined {
	if (!status || status.usable) return undefined;
	return `${status.name} unavailable: ${status.message}${status.fix ? `, user can run ${status.fix}` : ""}`;
}
