import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport } from "@plugboard/mcp";
import { captureLoginEnv, loadEnvSnapshot, saveEnvSnapshot } from "../upstream/env.ts";
import { spikeDir } from "./servers.ts";

/**
 * M0 spike: does a stdio server (npx chrome-devtools-mcp) start when the
 * daemon runs under launchd? Run the same check with launchd's bare
 * environment and with the login-shell snapshot.
 *
 *   plug spike env             capture and save the snapshot
 *   plug spike launchd         install a temporary LaunchAgent, run the check, remove it
 *   plug spike launchd-check   what the LaunchAgent runs
 */

const LABEL = "dev.plugboard.spike";
const SERVER = { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] };

export async function envSpike(): Promise<number> {
	const snapshot = await captureLoginEnv();
	await saveEnvSnapshot(snapshot);
	console.log(`Saved ${Object.keys(snapshot.env).length} variables from ${snapshot.shell}: ${Object.keys(snapshot.env).join(", ")}`);
	console.log(`PATH has ${snapshot.env.PATH?.split(":").length} entries`);
	return 0;
}

async function tryStdio(env: Record<string, string>): Promise<string> {
	const client = new McpClient({ name: "plugboard-spike", version: "0.0.0" });
	try {
		await client.connect(new StdioTransport({ ...SERVER, env, inheritEnv: false }));
		return `ok: ${(await client.listTools()).length} tools`;
	} catch (error) {
		return `failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200);
	} finally {
		await client.close().catch(() => undefined);
	}
}

export async function launchdCheck(): Promise<number> {
	const snapshot = await loadEnvSnapshot();
	const bare = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>;
	const result = {
		launchdPath: process.env.PATH,
		withLaunchdEnv: await tryStdio(bare),
		withSnapshot: snapshot ? await tryStdio({ ...snapshot.env }) : "no snapshot (run: plug spike env)",
	};
	await mkdir(join(spikeDir(), "out"), { recursive: true });
	await Bun.write(join(spikeDir(), "out", "launchd.json"), JSON.stringify(result, null, 2));
	console.log(JSON.stringify(result));
	return 0;
}

export async function launchdSpike(): Promise<number> {
	const binary = process.execPath;
	if (!binary.endsWith("/plug")) {
		console.error("Run this from the compiled binary (daemon/dist/plug), so launchd runs the real thing.");
		return 2;
	}
	const uid = process.getuid?.() ?? 501;
	const plist = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
	const outFile = join(spikeDir(), "out", "launchd.json");
	await mkdir(join(spikeDir(), "out"), { recursive: true });
	await rm(outFile, { force: true });
	const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
	<key>Label</key><string>${LABEL}</string>
	<key>ProgramArguments</key><array><string>${binary}</string><string>spike</string><string>launchd-check</string></array>
	<key>EnvironmentVariables</key><dict><key>PLUG_SPIKE_DIR</key><string>${spikeDir()}</string></dict>
	<key>RunAtLoad</key><true/>
	<key>StandardOutPath</key><string>${join(spikeDir(), "out", "launchd.stdout.log")}</string>
	<key>StandardErrorPath</key><string>${join(spikeDir(), "out", "launchd.stderr.log")}</string>
</dict></plist>
`;
	await Bun.write(plist, xml);
	try {
		await Bun.spawn(["launchctl", "bootstrap", `gui/${uid}`, plist]).exited;
		for (let i = 0; i < 120 && !(await Bun.file(outFile).exists()); i++) await Bun.sleep(1000);
		const done = await Bun.file(outFile).exists();
		console.log(done ? await Bun.file(outFile).text() : "Timed out waiting for the LaunchAgent (see out/launchd.stderr.log)");
		return done ? 0 : 1;
	} finally {
		await Bun.spawn(["launchctl", "bootout", `gui/${uid}/${LABEL}`], { stderr: "ignore" }).exited;
		await rm(plist, { force: true });
		console.log(`Removed the temporary LaunchAgent ${LABEL}.`);
	}
}
