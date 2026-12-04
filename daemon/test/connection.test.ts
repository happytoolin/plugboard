import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { validateConfig } from "../src/config/validate.ts";
import { SecretResolver } from "../src/secrets/resolve.ts";
import { openStateDb } from "../src/state/db.ts";
import { type ConnectionDeps, UpstreamConnection } from "../src/upstream/connection.ts";
import { EraCache } from "../src/upstream/era-cache.ts";
import { UpstreamPool } from "../src/upstream/pool.ts";

/**
 * The rules a connection keeps, whatever order closes, calls, and connects come in. Each test is a
 * path on which one of them once broke: a server left running with no one to stop it, a call failing
 * because of a close before it, a connected server shown as sleeping.
 */
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
const open: UpstreamConnection[] = [];

/** A server that starts and never answers, so a connect to it stays under way. */
const SILENT = ["-e", "setInterval(() => {}, 1000)"];
/** A server that answers, then ignores stdin closing and SIGTERM: stopping it takes 2.5 s. */
const SLOW_TO_STOP = [join(import.meta.dir, "..", "..", "packages", "mcp", "test", "fixtures", "stubborn-server.mjs")];

function deps(): ConnectionDeps {
	return {
		eraCache: new EraCache(openStateDb(":memory:")),
		resolver: new SecretResolver({}, async () => ({})),
		stdioEnv: async () => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" }),
		oauthRedirectUrl: "http://127.0.0.1:1/oauth/callback",
		failureBackoffMs: 0,
	};
}

/** A local server's config, and a way to see whether its process runs (a marker in its arguments). */
function serverConfig(args: string[] = [fixture, "legacy", ""]) {
	const marker = `plug-test-${randomBytes(6).toString("hex")}`;
	const { config } = validateConfig({ servers: { echo: { command: process.execPath, args: [...args, marker] } } });
	const running = () => Bun.spawnSync(["/usr/bin/pgrep", "-f", marker]).stdout.toString().trim() !== "";
	return { config, running };
}

/** A connection to a local server, and a way to see whether its process runs (a marker in its arguments). */
function connectionTo(args?: string[], knownLegacy = false) {
	const { config, running } = serverConfig(args);
	const server = config.servers.echo as NonNullable<(typeof config.servers)[string]>;
	const using = deps();
	// Known to be a 2025 server: no wait for it to ignore the 2026 probe first.
	if (knownLegacy) using.eraCache.remember("echo", server, "legacy", "2025-06-18");
	const connection = new UpstreamConnection("echo", server, using);
	open.push(connection);
	return { connection, running };
}

async function until(condition: () => boolean, ms = 3_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await Bun.sleep(20);
	}
	return condition();
}

afterEach(async () => {
	await Promise.all(open.splice(0).map((connection) => connection.close()));
});

describe("closing a connection while it connects", () => {
	it("starts no server when closed before the server was started", async () => {
		const { connection, running } = connectionTo();
		const connecting = connection.client();
		connecting.catch(() => {});
		await connection.close();
		await expect(connecting).rejects.toThrow("closed while it was opening");
		expect(connection.health.state).toBe("sleeping");
		// Long enough for a server started late to show up.
		await Bun.sleep(300);
		expect(running()).toBe(false);
	});

	it("stops a server that was started but had not answered yet", async () => {
		const { connection, running } = connectionTo(SILENT);
		const connecting = connection.client();
		connecting.catch(() => {});
		expect(await until(running)).toBe(true);
		await connection.close();
		await expect(connecting).rejects.toThrow("closed while it was opening");
		expect(await until(() => !running())).toBe(true);
	});

	it("connects again afterwards, with no wait", async () => {
		const { connection, running } = connectionTo();
		const connecting = connection.client();
		connecting.catch(() => {});
		await connection.close();
		await connecting.catch(() => {});
		expect((await connection.listTools()).tools.map((tool) => tool.name)).toEqual(["echo_echo", "add", "fail"]);
		await connection.close();
		expect(await until(() => !running())).toBe(true);
	});
});

describe("a call after a close", () => {
	it("connects afresh instead of waiting on the connect the close cancelled", async () => {
		const { connection } = connectionTo();
		const cancelled = connection.client();
		cancelled.catch(() => {});
		// What a sign-in does: reset, then load the tools. The reset is still closing when the call comes.
		const resetting = connection.reset();
		const listed = connection.listTools();
		await resetting;
		expect((await listed).tools.length).toBe(3);
		await expect(cancelled).rejects.toThrow("closed while it was opening");
	});
});

describe("what a connection says about itself", () => {
	it("is not connected from the moment a close begins, and is connected again after a reconnect during it", async () => {
		const { connection, running } = connectionTo(SLOW_TO_STOP, true);
		await connection.client();
		expect(connection.health.state).toBe("ok");
		// The idle timer closes without anyone waiting for it; stopping this server takes seconds.
		const closing = connection.close("idle");
		expect(connection.health.state).toBe("sleeping");
		await connection.client();
		expect(connection.health.state).toBe("ok");
		await closing;
		// The close that just finished belongs to the old process: it says nothing about the new one.
		expect(connection.health.state).toBe("ok");
		await connection.close();
		expect(await until(() => !running(), 5_000)).toBe(true);
	}, 15_000);
});

describe("a connection the pool let go of", () => {
	it("refuses calls after shutdown instead of starting its server again", async () => {
		const { config, running } = serverConfig();
		const pool = new UpstreamPool(config, deps());
		const connection = pool.get("echo") as UpstreamConnection;
		await connection.client();
		await pool.closeAll();
		// A script still running when Plugboard stops makes its next call.
		await expect(connection.listTools()).rejects.toThrow("Plugboard is stopping");
		await Bun.sleep(200);
		expect(running()).toBe(false);
	});

	it("refuses calls after its server was removed from the config", async () => {
		const { config, running } = serverConfig();
		const pool = new UpstreamPool(config, deps());
		const held = pool.get("echo") as UpstreamConnection;
		pool.update({ ...config, servers: {} });
		expect(pool.get("echo")).toBeUndefined();
		await expect(held.listTools()).rejects.toThrow("settings just changed");
		await Bun.sleep(200);
		expect(running()).toBe(false);
	});
});
