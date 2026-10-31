import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findDaemon } from "../src/cli/daemon-client.ts";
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
