import { randomBytes } from "node:crypto";
import { ensurePort } from "../config/file.ts";
import { proofMatches, readToken } from "../server/token.ts";
import { injectContext } from "../trace/telemetry.ts";

/** A running daemon, found through its health endpoint and the token file. */
export interface DaemonHandle {
	/** Where it is now: it changes if the daemon moves to another port. */
	readonly base: string;
	fetch(path: string, init?: RequestInit): Promise<Response>;
	/** Re-read the token file, for example after the daemon restarted with a new token. */
	reloadToken(): Promise<boolean>;
}

export async function daemonPort(configPath?: string): Promise<number> {
	return (await ensurePort(configPath)).config.port;
}

/** Whether the daemon at `base` proves it holds `token` (an HMAC of a fresh nonce). */
async function proves(base: string, token: string, timeoutMs: number): Promise<boolean> {
	const nonce = randomBytes(16).toString("hex");
	try {
		const response = await fetch(`${base}/api/health?nonce=${nonce}`, { signal: AbortSignal.timeout(timeoutMs) });
		if (!response.ok) return false;
		const body = (await response.json()) as { ok?: boolean; proof?: unknown };
		return body.ok === true && proofMatches(token, nonce, body.proof);
	} catch {
		return false;
	}
}

/**
 * The daemon, if one answers on the configured port within `timeoutMs` and proves it holds our token.
 * Without the proof, whatever listens on the port while the daemon is down would receive the token
 * with the first request.
 *
 * Long-lived handles (the `plug mcp` bridge) follow the daemon: when a request can't connect, the
 * port is read again, and a daemon that proves itself at the new port takes the request.
 */
export async function findDaemon(configPath?: string, timeoutMs = 400): Promise<DaemonHandle | undefined> {
	if (process.env.PLUG_NO_DAEMON) return undefined;
	let token = await readToken();
	if (!token) return undefined;
	let base = `http://127.0.0.1:${await daemonPort(configPath)}`;
	if (!(await proves(base, token, timeoutMs))) return undefined;

	const moved = async (): Promise<boolean> => {
		const port = await daemonPort(configPath).catch(() => undefined);
		const next = `http://127.0.0.1:${port}`;
		if (port === undefined || next === base || !token || !(await proves(next, token, timeoutMs))) return false;
		base = next;
		return true;
	};
	const send = (path: string, init: RequestInit) =>
		// traceparent: the daemon's spans for this request join the calling command's trace.
		fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...injectContext(), ...init.headers } });

	return {
		get base() {
			return base;
		},
		async fetch(path, init = {}) {
			try {
				return await send(path, init);
			} catch (error) {
				// Nothing listening: the daemon may have moved to another port. Bodies are strings, so a retry can resend.
				if (init.signal?.aborted || !(await moved())) throw error;
				return send(path, init);
			}
		},
		async reloadToken() {
			const fresh = await readToken();
			if (!fresh || fresh === token) return false;
			// Only switch to a token the daemon proves it holds.
			if (!(await proves(base, fresh, timeoutMs))) return false;
			token = fresh;
			return true;
		},
	};
}
