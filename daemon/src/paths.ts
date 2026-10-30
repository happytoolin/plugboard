import { homedir } from "node:os";
import { join } from "node:path";

/** State directory. `PLUG_HOME` overrides it (tests, spikes). */
export function stateDir(): string {
	return process.env.PLUG_HOME ?? join(homedir(), "Library", "Application Support", "Plugboard");
}

/** The daemon's bearer token (0600). The CLI and the app read it from here. */
export function tokenPath(): string {
	return join(stateDir(), "token");
}

export function logDir(): string {
	return process.env.PLUG_HOME ? join(stateDir(), "logs") : join(homedir(), "Library", "Logs", "Plugboard");
}

export const LAUNCH_AGENT_LABEL = "dev.plugboard.daemon";

export function launchAgentPath(): string {
	return join(homedir(), "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

/** The command that runs this program: the compiled binary, or bun plus this script from source. */
export function selfCommand(): string[] {
	const compiled = import.meta.url.includes("$bunfs");
	return compiled ? [process.execPath] : [process.execPath, Bun.main];
}
