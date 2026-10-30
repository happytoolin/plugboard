import { join } from "node:path";

export type SpikeServer =
	| { name: string; url: string; headers?: Record<string, string>; note?: string }
	| { name: string; command: string; args?: string[]; env?: Record<string, string>; note?: string };

export function isRemote(server: SpikeServer): server is Extract<SpikeServer, { url: string }> {
	return "url" in server;
}

/**
 * The repo's spikes/m0 folder. From source it is found next to this file; the
 * compiled binary has no source tree, so it uses PLUG_SPIKE_DIR or the cwd.
 */
export function spikeDir(): string {
	if (process.env.PLUG_SPIKE_DIR) return process.env.PLUG_SPIKE_DIR;
	if (import.meta.dir.includes("$bunfs")) return join(process.cwd(), "spikes/m0");
	return join(import.meta.dir, "../../../spikes/m0");
}

/** Spike server list: spikes/m0/servers.local.json (gitignored; holds your endpoints). */
export async function loadSpikeServers(path?: string): Promise<SpikeServer[]> {
	const file = path ?? join(spikeDir(), "servers.local.json");
	const raw = (await Bun.file(file).json()) as { servers: Record<string, Omit<SpikeServer, "name">> };
	return Object.entries(raw.servers).map(([name, entry]) => ({ name, ...entry }) as SpikeServer);
}
