import { McpClient, StdioTransport, StreamableHttpTransport } from "@plugboard/mcp";
import { readAccessToken } from "../secrets/oauth-store.ts";
import { loadEnvSnapshot } from "../upstream/env.ts";
import { isRemote, loadSpikeServers, type SpikeServer } from "./servers.ts";

/**
 * M1 check: connect real servers through the pi-mcp fork with `negotiation: "auto"` and report the
 * era each one lands on. Servers that need a token you have not signed in for are skipped.
 *
 *   plug spike era [name…] [--call <server> <tool> '{json}']
 */
async function connect(server: SpikeServer): Promise<McpClient> {
	const client = new McpClient({ name: "plugboard", version: "0.0.0", negotiation: "auto" });
	if (isRemote(server)) {
		const token = await readAccessToken(server.name);
		const headers = { ...server.headers, ...(token ? { authorization: `Bearer ${token}` } : {}) };
		await client.connect(new StreamableHttpTransport({ url: server.url, headers }));
	} else {
		const env = { ...(await loadEnvSnapshot())?.env, ...server.env };
		await client.connect(new StdioTransport({ command: server.command, args: server.args, env, inheritEnv: false }));
	}
	return client;
}

export async function eraSpike(argv: string[]): Promise<number> {
	const callAt = argv.indexOf("--call");
	const call = callAt >= 0 ? { server: argv[callAt + 1], tool: argv[callAt + 2], args: JSON.parse(argv[callAt + 3] ?? "{}") } : undefined;
	const names = (callAt >= 0 ? argv.slice(0, callAt) : argv).filter((a) => !a.startsWith("-"));
	const servers = (await loadSpikeServers()).filter((s) => (names.length ? names.includes(s.name) : true));
	let failures = 0;
	await Promise.all(
		servers.map(async (server) => {
			const started = performance.now();
			if (isRemote(server) && !(await readAccessToken(server.name)) && !["aws", "deepwiki"].includes(server.name)) {
				console.log(`${server.name.padEnd(17)} skipped (not signed in)`);
				return;
			}
			try {
				const client = await connect(server);
				const tools = await client.listTools();
				const ms = Math.round(performance.now() - started);
				console.log(
					`${server.name.padEnd(17)} ${String(client.era).padEnd(7)} ${String(client.protocolVersion).padEnd(11)} ${String(tools.length).padStart(3)} tools  ${ms} ms  ${client.serverInfo ? `${client.serverInfo.name} ${client.serverInfo.version}` : "(no serverInfo)"}`,
				);
				if (call && call.server === server.name && call.tool) {
					const result = await client.callTool(call.tool, call.args);
					const bytes = JSON.stringify(result).length;
					console.log(`  call ${call.tool}: isError=${result.isError === true} structured=${result.structuredContent !== undefined} ${bytes} bytes`);
				}
				await client.close();
			} catch (error) {
				failures++;
				console.log(`${server.name.padEnd(17)} FAILED ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`.slice(0, 220));
			}
		}),
	);
	return failures === 0 ? 0 : 1;
}
