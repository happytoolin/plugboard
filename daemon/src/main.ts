#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };

const HELP = `plug ${pkg.version}: one local hub for all your MCP servers

Usage:
  plug version
  plug spike <name> [args]   M0 experiments: codemode, probe, connect, env, launchd
`;

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	switch (command) {
		case "version":
		case "--version":
			console.log(pkg.version);
			return 0;
		case "spike": {
			const { runSpike } = await import("./spike/index.ts");
			return runSpike(rest);
		}
		case undefined:
		case "help":
		case "--help":
		case "-h":
			console.log(HELP);
			return 0;
		default:
			console.error(`Unknown command: ${command}\n\n${HELP}`);
			return 2;
	}
}

process.exitCode = await main(process.argv.slice(2));
