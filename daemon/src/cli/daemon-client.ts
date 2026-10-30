import { randomBytes } from "node:crypto";
import { loadConfig } from "../config/file.ts";
import { proofMatches, readToken } from "../server/token.ts";
import { injectContext } from "../trace/telemetry.ts";

/** A running daemon, found through its health endpoint and the token file. */
export interface DaemonHandle {
	base: string;
	fetch(path: string, init?: RequestInit): Promise<Response>;
	/** Re-read the token file, for example after the daemon restarted with a new token. */
	reloadToken(): Promise<boolean>;
}

export async function daemonPort(configPath?: string): Promise<number> {
	const loaded = await loadConfig(configPath);
	return loaded.config.port;
}

/**
 * The daemon, if one answers on the configured port within `timeoutMs` and proves it holds our token
 * (an HMAC of a fresh nonce). Without the proof, whatever listens on the port while the daemon is down
 * would receive the token with the first request.
 */
export async function findDaemon(configPath?: string, timeoutMs = 400): Promise<DaemonHandle | undefined> {
	if (process.env.PLUG_NO_DAEMON) return undefined;
	let token = await readToken();
	if (!token) return undefined;
	const port = await daemonPort(configPath);
	const base = `http://127.0.0.1:${port}`;
	const nonce = randomBytes(16).toString("hex");
	try {
		const response = await fetch(`${base}/api/health?nonce=${nonce}`, { signal: AbortSignal.timeout(timeoutMs) });
		if (!response.ok) return undefined;
		const body = (await response.json()) as { ok?: boolean; proof?: unknown };
		if (!body.ok || !proofMatches(token, nonce, body.proof)) return undefined;
	} catch {
		return undefined;
	}
	return {
		base,
		fetch: (path, init = {}) =>
			// traceparent: the daemon's spans for this request join the calling command's trace.
			fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...injectContext(), ...init.headers } }),
		async reloadToken() {
			const fresh = await readToken();
			if (!fresh || fresh === token) return false;
			// Only switch to a token the daemon proves it holds.
			const check = randomBytes(16).toString("hex");
			const response = await fetch(`${base}/api/health?nonce=${check}`, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
			const body = (await response?.json().catch(() => undefined)) as { proof?: unknown } | undefined;
			if (!proofMatches(fresh, check, body?.proof)) return false;
			token = fresh;
			return true;
		},
	};
}
