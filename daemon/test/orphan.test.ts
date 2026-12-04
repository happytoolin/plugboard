import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `plug mcp` must go away with its client. A client that crashes stops reading the server's stdout
 * before (or without ever) closing its stdin; the server then once stayed behind for good, using a
 * whole CPU core. Each test here leaves stdin open, so only the unread stdout can end the process.
 */
const daemon = join(import.meta.dir, "..");
const main = join(daemon, "src", "main.ts");
const INITIALIZE = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "gone", version: "1" } } })}\n`;
let home: string;
let env: Record<string, string>;
const started: Bun.Subprocess[] = [];

/** The processes a shell started, so a server that failed to exit does not outlive the test. */
function childrenOf(pid: number): number[] {
	const out = Bun.spawnSync(["/usr/bin/pgrep", "-P", String(pid)]).stdout.toString();
	return out.split("\n").filter(Boolean).map(Number);
}

/** `plug mcp` with stdin held open by the test and stdout going to a reader that exits at once. */
function serverNobodyReads(extra: Record<string, string> = {}) {
	const proc = Bun.spawn(["/bin/sh", "-c", '"$@" | true', "sh", process.execPath, main, "mcp"], { cwd: daemon, env: { ...env, ...extra }, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
	started.push(proc);
	return proc;
}

async function exitsWithin(proc: Bun.Subprocess, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const exited = await Promise.race([proc.exited.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
	clearTimeout(timer);
	return exited;
}

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-orphan-"));
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ servers: {} }));
});

afterEach(() => {
	for (const proc of started.splice(0)) {
		for (const pid of childrenOf(proc.pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		proc.kill("SIGKILL");
	}
});

afterAll(async () => {
	await rm(home, { recursive: true, force: true });
});

describe("plug mcp when its client stops reading", () => {
	it("exits when serving on its own", async () => {
		const proc = serverNobodyReads({ PLUG_NO_DAEMON: "1" });
		// The reply to this cannot be written: nobody holds the other end of stdout.
		proc.stdin.write(INITIALIZE);
		proc.stdin.flush();
		expect(await exitsWithin(proc, 8_000)).toBe(true);
	}, 15_000);

	it("exits when relaying to the daemon", async () => {
		const running = Bun.spawn([process.execPath, main, "daemon", "run"], { cwd: daemon, env, stdout: "ignore", stderr: "pipe" });
		try {
			// The daemon prints one line (on stderr) once it listens.
			const reader = running.stderr.getReader();
			const first = new TextDecoder().decode((await reader.read()).value);
			reader.releaseLock();
			expect(first).toContain("listening on");

			const proc = serverNobodyReads();
			proc.stdin.write(INITIALIZE);
			proc.stdin.flush();
			expect(await exitsWithin(proc, 8_000)).toBe(true);
		} finally {
			running.kill("SIGTERM");
			await running.exited;
		}
	}, 30_000);
});
