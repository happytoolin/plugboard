import { randomBytes } from "node:crypto";
import { configPath as defaultConfigPath, ensurePort } from "../config/file.ts";
import { LAUNCH_AGENT_LABEL, launchAgentPath } from "../paths.ts";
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

/** The daemon, as soon as it answers, or undefined once `timeoutMs` have passed without it. */
export async function waitForDaemon(configPath: string | undefined, timeoutMs: number, pollMs = 250): Promise<DaemonHandle | undefined> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const daemon = await findDaemon(configPath);
		if (daemon || Date.now() >= deadline) return daemon;
		await Bun.sleep(pollMs);
	}
}

const unxml = (text: string) => text.replace(/&(amp|lt|gt);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">" })[name] as string);

/**
 * Whether a LaunchAgent (its plist text) runs the daemon for this state folder and config. It names
 * them only when they are not the defaults (see `plug daemon install`).
 */
export function launchAgentIsFor(plist: string, home: string | undefined, config: string): boolean {
	const value = (key: string) => {
		const found = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1];
		return found === undefined ? undefined : unxml(found);
	};
	return value("PLUG_HOME") === home && (value("PLUG_CONFIG") ?? defaultConfigPath({})) === config;
}

/**
 * Whether launchd is running the daemon for this setup, or about to: its LaunchAgent is installed for
 * this state folder and config, and loaded. `plug daemon stop` unloads it, so a daemon stopped on
 * purpose is not expected, and nothing waits for it.
 */
export async function daemonExpected(configPath = defaultConfigPath()): Promise<boolean> {
	if (process.platform !== "darwin" || process.env.PLUG_NO_DAEMON) return false;
	const plist = Bun.file(launchAgentPath());
	if (!(await plist.exists()) || !launchAgentIsFor(await plist.text(), process.env.PLUG_HOME, configPath)) return false;
	try {
		const proc = Bun.spawn(["/bin/launchctl", "print", `gui/${process.getuid?.() ?? 501}/${LAUNCH_AGENT_LABEL}`], { stdout: "ignore", stderr: "ignore" });
		const timer = setTimeout(() => proc.kill(), 2_000);
		const code = await proc.exited;
		clearTimeout(timer);
		return code === 0;
	} catch {
		return false;
	}
}
