import { loadConfig } from "../config/file.ts";
import { readToken } from "../server/token.ts";

/** A running daemon, found through its health endpoint and the token file. */
export interface DaemonHandle {
	base: string;
	token: string;
	fetch(path: string, init?: RequestInit): Promise<Response>;
}

export async function daemonPort(configPath?: string): Promise<number> {
	const loaded = await loadConfig(configPath);
	return loaded.config.port;
}

/** The daemon, if one answers on the configured port within `timeoutMs`. */
export async function findDaemon(configPath?: string, timeoutMs = 400): Promise<DaemonHandle | undefined> {
	if (process.env.PLUG_NO_DAEMON) return undefined;
	const port = await daemonPort(configPath);
	const base = `http://127.0.0.1:${port}`;
	try {
		const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
		if (!response.ok || !((await response.json()) as { ok?: boolean }).ok) return undefined;
	} catch {
		return undefined;
	}
	const token = await readToken();
	if (!token) return undefined;
	return {
		base,
		token,
		fetch: (path, init = {}) =>
			fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } }),
	};
}
