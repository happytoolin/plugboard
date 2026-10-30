import { homedir } from "node:os";
import { join } from "node:path";

/** State directory. `PLUG_HOME` overrides it (tests, spikes). */
export function stateDir(): string {
	return process.env.PLUG_HOME ?? join(homedir(), "Library", "Application Support", "Plugboard");
}
