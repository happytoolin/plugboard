import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findDaemon, launchAgentIsFor, waitForDaemon } from "../src/cli/daemon-client.ts";
import { configPath } from "../src/config/file.ts";
import { ensureToken, healthProof } from "../src/server/token.ts";

/** A stand-in daemon: answers health (with the proof only if it holds the token) and says its name. */
function fakeDaemon(name: string, token: string | undefined) {
	return Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/api/health") {
				const nonce = url.searchParams.get("nonce") ?? "";
				return Response.json({ ok: true, ...(token ? { proof: healthProof(token, nonce) } : {}) });
			}
			return Response.json({ name });
		},
	});
}

describe("findDaemon", () => {
	let home: string;
	let config: string;
	let token: string;
	const saved = process.env.PLUG_HOME;
	const writePort = (port: number) => Bun.write(config, JSON.stringify({ servers: {}, port }));

	beforeAll(async () => {
		home = await mkdtemp(join(tmpdir(), "plug-client-"));
		config = join(home, "config.jsonc");
		process.env.PLUG_HOME = home;
		token = await ensureToken();
	});
	afterAll(async () => {
		if (saved === undefined) delete process.env.PLUG_HOME;
		else process.env.PLUG_HOME = saved;
		await rm(home, { recursive: true, force: true });
	});

	it("follows the daemon to a new port, once it proves it holds the token", async () => {
		const first = fakeDaemon("first", token);
		await writePort(first.port as number);
		const daemon = await findDaemon(config);
		expect(await (await daemon?.fetch("/api/who"))?.json()).toEqual({ name: "first" });

		first.stop(true);
		const second = fakeDaemon("second", token);
		await writePort(second.port as number);
		expect(await (await daemon?.fetch("/api/who"))?.json()).toEqual({ name: "second" });
		expect(daemon?.base).toBe(`http://127.0.0.1:${second.port}`);

		// Something else on the new port gets nothing.
		second.stop(true);
		const impostor = fakeDaemon("impostor", undefined);
		await writePort(impostor.port as number);
		await expect(daemon?.fetch("/api/who")).rejects.toThrow();
		impostor.stop(true);
	});
});

describe("waiting for a daemon that is starting", () => {
	let home: string;
	let config: string;
	let token: string;
	const saved = process.env.PLUG_HOME;

	beforeAll(async () => {
		home = await mkdtemp(join(tmpdir(), "plug-wait-"));
		config = join(home, "config.jsonc");
		process.env.PLUG_HOME = home;
		token = await ensureToken();
	});
	afterAll(async () => {
		if (saved === undefined) delete process.env.PLUG_HOME;
		else process.env.PLUG_HOME = saved;
		await rm(home, { recursive: true, force: true });
	});

	it("finds a daemon that begins to listen during the wait", async () => {
		// The port is in the config before the daemon listens on it, as at login.
		const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
		const port = probe.port as number;
		probe.stop(true);
		await Bun.write(config, JSON.stringify({ servers: {}, port }));
		expect(await findDaemon(config)).toBeUndefined();
		let late: ReturnType<typeof Bun.serve> | undefined;
		const starting = setTimeout(() => {
			late = Bun.serve({
				port,
				hostname: "127.0.0.1",
				fetch: (request) => Response.json({ ok: true, proof: healthProof(token, new URL(request.url).searchParams.get("nonce") ?? "") }),
			});
		}, 400);
		const began = Date.now();
		const daemon = await waitForDaemon(config, 5_000, 50);
		clearTimeout(starting);
		expect(daemon?.base).toBe(`http://127.0.0.1:${port}`);
		expect(Date.now() - began).toBeLessThan(3_000);
		late?.stop(true);
	});

	it("gives up when none comes", async () => {
		const began = Date.now();
		expect(await waitForDaemon(config, 300, 50)).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(2_000);
	});
});

describe("whose daemon a LaunchAgent runs", () => {
	const agent = (env = "") => `<plist version="1.0"><dict><key>Label</key><string>dev.plugboard.daemon</string>${env}</dict></plist>`;
	const variables = (pairs: Record<string, string>) => `<key>EnvironmentVariables</key>\n\t<dict>${Object.entries(pairs).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join("")}</dict>`;
	const usual = configPath({});

	it("is this setup's when neither names a state folder or a config", () => {
		expect(launchAgentIsFor(agent(), undefined, usual)).toBe(true);
	});

	it("is not a test's or another setup's", () => {
		// A test's temp home, on a machine where the real daemon is installed: nothing to wait for.
		expect(launchAgentIsFor(agent(), "/tmp/plug-test", usual)).toBe(false);
		expect(launchAgentIsFor(agent(), undefined, "/tmp/other/config.jsonc")).toBe(false);
		expect(launchAgentIsFor(agent(variables({ PLUG_HOME: "/data/plug" })), undefined, usual)).toBe(false);
	});

	it("matches a state folder and config it was installed with", () => {
		const installed = agent(variables({ PLUG_HOME: "/data/a&amp;b", PLUG_CONFIG: "/data/config.jsonc" }));
		expect(launchAgentIsFor(installed, "/data/a&b", "/data/config.jsonc")).toBe(true);
		expect(launchAgentIsFor(installed, "/data/a&b", usual)).toBe(false);
	});
});
