import childProcess from "node:child_process";
import { join, resolve } from "node:path";
import { mock } from "bun:test";

/**
 * Preloaded by `bun run test:binary`: every `bun src/main.ts …` a test starts becomes the built plug, so the suite covers
 * what people install, trimmed of the parts of Bun it doesn't use. Tests that call the code directly still run the source.
 */
const binary = resolve(process.env.PLUG_TEST_BINARY ?? "dist/plug");
const main = join(import.meta.dir, "..", "src", "main.ts");
if (!(await Bun.file(binary).exists())) throw new Error(`No ${binary}. Build it first: bun run build`);
let started = 0;

const swap = (command: string[]): string[] => {
	if (command[1] !== main) return command;
	started++;
	return [binary, ...command.slice(2)];
};
const { spawn, spawnSync } = Bun;
Bun.spawn = ((command: string[], options?: object) => (Array.isArray(command) ? spawn(swap(command), options as never) : spawn(command))) as typeof Bun.spawn;
Bun.spawnSync = ((command: string[], options?: object) => (Array.isArray(command) ? spawnSync(swap(command), options as never) : spawnSync(command))) as typeof Bun.spawnSync;
// The MCP client's stdio transport starts servers through cross-spawn, which uses this one.
const original = childProcess.spawn;
const patched = ((command: string, args: string[] = [], options: object = {}) => {
	const [bin, ...rest] = swap([command, ...args]);
	return original(bin as string, rest, options);
}) as typeof childProcess.spawn;
mock.module("node:child_process", () => ({ ...childProcess, default: { ...childProcess, spawn: patched }, spawn: patched }));
mock.module("child_process", () => ({ ...childProcess, default: { ...childProcess, spawn: patched }, spawn: patched }));
process.on("exit", () => console.error(`[binary] ${started} runs of ${binary}`));
