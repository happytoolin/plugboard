import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { selfCommand } from "../paths.ts";
import { readToken } from "../server/token.ts";
import { parseArgs, UsageError } from "./args.ts";
import { writeClientFile } from "./client-file.ts";
import type { Context } from "./context.ts";
import { emit, table } from "./output.ts";
import { c, hint, sym } from "./style.ts";

/**
 * `plug connect <client>`: add Plugboard to an agent's MCP config, as the stdio command `plug mcp`.
 * That command relays to the daemon when it runs, so the config never holds a token and works either
 * way. Every change backs up the client's file first; `--undo` removes only the Plugboard entry.
 *
 * Desktop apps read their config only at launch: an app already running when Plugboard was added
 * shows "restart to load", and `--restart` quits and reopens it. `--url` prints the HTTP address
 * for clients that connect by URL.
 */

const NAME = "plugboard";

type Client =
	| { kind: "cli"; label: string; bin: string; add: (command: string[]) => string[]; remove: string[]; check: string[]; file: () => string }
	| {
			kind: "json";
			label: string;
			file: () => string;
			app?: { process: string; name: string };
			/** The entry in the client's own shape, when it isn't just the command and its arguments. */
			entry?: (command: string, args: string[]) => Record<string, unknown>;
			/** What to do next, for a client that needs no restart. */
			next?: string;
	  };

const home = () => homedir();

const CLIENTS: Record<string, Client> = {
	"claude-code": {
		kind: "cli",
		label: "Claude Code",
		bin: process.env.PLUG_CLAUDE_BIN ?? "claude",
		add: (command) => ["mcp", "add", "--scope", "user", NAME, "--", ...command],
		remove: ["mcp", "remove", "--scope", "user", NAME],
		check: ["mcp", "get", NAME],
		file: () => join(home(), ".claude.json"),
	},
	codex: {
		kind: "cli",
		label: "Codex",
		bin: process.env.PLUG_CODEX_BIN ?? "codex",
		add: (command) => ["mcp", "add", NAME, "--", ...command],
		remove: ["mcp", "remove", NAME],
		check: ["mcp", "get", NAME],
		file: () => join(home(), ".codex", "config.toml"),
	},
	cursor: { kind: "json", label: "Cursor", file: () => join(home(), ".cursor", "mcp.json") },
	// Plugboard's four tools directly: Pi's own code mode would wrap Plugboard's in a second sandbox,
	// and in evals that took twice the turns and nearly three times the tokens.
	pi: { kind: "json", label: "Pi", file: () => join(home(), ".pi", "agent", "mcp.json"), entry: (command, args) => ({ command, args, exposure: "direct" }) },
	"claude-desktop": {
		kind: "json",
		label: "Claude Desktop",
		file: () => join(home(), "Library", "Application Support", "Claude", "claude_desktop_config.json"),
		app: { process: "Claude", name: "Claude" },
	},
	// Devin Local (desktop) and the Devin CLI share this user-level file; a new session loads it.
	devin: { kind: "json", label: "Devin", file: () => join(home(), ".config", "devin", "mcp_config.json") },
	// T3 Code gives its servers to the agents it runs, on top of the ones in their own configs. It watches this file, and
	// reads it as soon as it is saved. The entry is in the shape T3 Code writes itself.
	"t3-code": {
		kind: "json",
		label: "T3 Code",
		file: () => join(process.env.T3CODE_HOME || join(home(), ".t3"), "userdata", "settings.json"),
		entry: (command, args) => ({ enabled: true, transport: { type: "stdio", command, args, env: [] } }),
		next: "T3 Code has it already: the agents you start there from now on can use it.",
	},
};

/** Where a client keeps its MCP servers (for `plug import`, which reads them). */
export function clientConfigFile(id: "claude-code" | "codex" | "cursor" | "pi" | "claude-desktop" | "devin" | "t3-code"): string {
	return (CLIENTS[id] as Client).file();
}

function serverCommand(): string[] {
	return [...selfCommand(), "mcp"];
}

async function run(bin: string, args: string[]): Promise<{ code: number; out: string }> {
	try {
		const proc = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { code, out: `${out}${err}`.trim() };
	} catch (error) {
		return { code: 127, out: error instanceof Error ? error.message : String(error) };
	}
}

/** Copy a client's config to Plugboard's backups folder before changing it. Shared with `plug import --move`. */
export async function backup(ctx: Context, client: string, file: string): Promise<string | undefined> {
	if (!(await Bun.file(file).exists())) return undefined;
	const dir = join(dirname(ctx.path), "backups");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const target = join(dir, `${client}-${new Date().toISOString().replace(/[:.]/g, "-")}-${basename(file)}`);
	await copyFile(file, target);
	await chmod(target, 0o600);
	return target;
}

async function jsonEntry(file: string): Promise<unknown> {
	const handle = Bun.file(file);
	if (!(await handle.exists())) return undefined;
	const raw = parse(await handle.text(), [], { allowTrailingComma: true }) as { mcpServers?: Record<string, unknown> } | undefined;
	return raw?.mcpServers?.[NAME];
}

async function editJson(file: string, value: unknown): Promise<void> {
	const handle = Bun.file(file);
	const text = (await handle.exists()) ? await handle.text() : "{}\n";
	// An edit to a broken file would only bury the mistake, and some apps drop every setting when they can't read theirs.
	const problems: ParseError[] = [];
	parse(text, problems, { allowTrailingComma: true });
	if (problems.length > 0) throw new UsageError(`${file} isn't valid JSON, so Plugboard left it alone. Fix it, then try again.`);
	const edited = applyEdits(text, modify(text, ["mcpServers", NAME], value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
	await writeClientFile(file, edited);
}

/** A desktop app that has been running since before its config last changed: it hasn't loaded Plugboard yet. */
async function needsRestart(client: Client): Promise<boolean> {
	if (client.kind !== "json" || !client.app || process.env.PLUG_NO_APP) return false;
	const pid = (await run("/usr/bin/pgrep", ["-x", client.app.process])).out.split("\n")[0]?.trim();
	if (!pid || !/^\d+$/.test(pid)) return false;
	const started = Date.parse((await run("/bin/ps", ["-o", "lstart=", "-p", pid])).out);
	const changed = (await stat(client.file()).catch(() => undefined))?.mtimeMs;
	return Number.isFinite(started) && changed !== undefined && started < changed;
}

/** For `plug import --move`: a desktop client still running on its config from before the change. */
export async function clientNeedsRestart(id: "claude-desktop"): Promise<boolean> {
	return needsRestart(CLIENTS[id] as Client);
}

/** Quit the app politely and open it again, so it reads its config. */
async function restartApp(app: { name: string }): Promise<boolean> {
	await run("/usr/bin/osascript", ["-e", `tell application "${app.name}" to quit`]);
	for (let i = 0; i < 40; i++) {
		if ((await run("/usr/bin/pgrep", ["-x", app.name])).code !== 0) break;
		await Bun.sleep(250);
	}
	return (await run("/usr/bin/open", ["-a", app.name])).code === 0;
}

/** Plugboard's HTTP address: the URL with a bearer header, or the token in the path for URL-only clients. */
async function urlCommand(ctx: Context): Promise<number> {
	const { config } = await ctx.config();
	const token = await readToken();
	if (!token) throw new UsageError("No token yet: start the daemon once with plug daemon start");
	const url = `http://127.0.0.1:${config.port}/mcp`;
	emit(
		ctx,
		() =>
			[
				`${c.dim("URL     ")} ${c.bold(url)}`,
				`${c.dim("Header  ")} Authorization: Bearer ${token}`,
				`${c.dim("Or      ")} ${url}/${token}  ${c.dim("(for clients that only take a URL)")}`,
				"",
				hint("Treat both like a password. Only this Mac can reach them; the daemon must be running."),
			].join("\n"),
		{ url, headers: { Authorization: `Bearer ${token}` }, urlWithToken: `${url}/${token}` },
	);
	return 0;
}

async function isConnected(client: Client): Promise<boolean> {
	if (client.kind === "json") {
		const entry = await jsonEntry(client.file());
		return entry !== undefined && (entry as { enabled?: unknown } | null)?.enabled !== false;
	}
	return (await run(client.bin, client.check)).code === 0;
}

export async function connectCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	const [name] = args.positionals;
	const command = serverCommand();
	if (args.booleans.has("url")) return urlCommand(ctx);

	if (!name) {
		const rows = await Promise.all(
			Object.entries(CLIENTS).map(async ([id, client]) => {
				// A JSON client is installed once its config folder exists: Devin makes the folder but not the file.
				const present = client.kind === "cli" ? Boolean(Bun.which(client.bin)) : Boolean(await stat(dirname(client.file())).catch(() => undefined));
				const connected = present ? await isConnected(client) : false;
				return { id, label: client.label, present, connected, ...(connected && (await needsRestart(client)) ? { needsRestart: true } : {}) };
			}),
		);
		emit(
			ctx,
			() =>
				`${table(
					rows.map((r) => [
						c.bold(r.id),
						r.label,
						!r.present
							? `${c.dim(sym.ring)} ${c.dim("not installed")}`
							: r.needsRestart
								? `${c.yellow(sym.dot)} ${c.yellow(`connected · restart ${r.label} to load it`)}`
								: r.connected
									? `${c.green(sym.dot)} ${c.green("connected")}`
									: `${c.dim(sym.dot)} not connected`,
					]),
					["CLIENT", "APP", "STATUS"],
				)}\n\n${hint("plug connect <client>   (undo: plug connect <client> --undo; --restart reopens a desktop app)")}\n${hint(`any other MCP client: a stdio server that runs ${command.join(" ")}, or by URL: plug connect --url`)}`,
			{ clients: rows, command },
		);
		return 0;
	}

	const client = CLIENTS[name];
	if (!client) throw new UsageError(`Unknown client "${name}". Known: ${Object.keys(CLIENTS).join(", ")}`);
	const undo = args.booleans.has("undo");
	const saved = await backup(ctx, name, client.file());

	if (client.kind === "json") {
		await editJson(client.file(), undo ? undefined : (client.entry ?? ((bin, args) => ({ command: bin, args })))(command[0] as string, command.slice(1)));
	} else {
		if (!Bun.which(client.bin) && !client.bin.includes("/")) throw new UsageError(`${client.label} (${client.bin}) is not on PATH`);
		if (undo) {
			const result = await run(client.bin, client.remove);
			if (result.code !== 0 && !/not found|no .*server/i.test(result.out)) throw new Error(`${client.bin} ${client.remove.join(" ")}: ${result.out}`);
		} else {
			// Replace an older entry so the command is current.
			await run(client.bin, client.remove);
			const result = await run(client.bin, client.add(command));
			if (result.code !== 0) throw new Error(`${client.bin} mcp add failed: ${result.out}`);
		}
	}
	// Desktop apps read their config at launch: reopen one only when asked.
	let restart = client.kind === "json" && client.next ? ` ${client.next}` : client.kind === "json" || name === "claude-code" ? ` Restart ${client.label} (or start a new session) to load it.` : "";
	if (!undo && client.kind === "json" && client.app && (await needsRestart(client))) {
		if (args.booleans.has("restart")) restart = (await restartApp(client.app)) ? ` Reopened ${client.label}, so it loads Plugboard now.` : ` Couldn't reopen ${client.label}; quit and open it yourself.`;
		else restart = ` ${client.label} is running: quit and reopen it to load Plugboard (or run plug connect ${name} --restart).`;
	}
	emit(
		ctx,
		undo
			? `${sym.ok()} Removed Plugboard from ${c.bold(client.label)}.${saved ? c.dim(` Backup: ${saved}`) : ""}`
			: `${sym.ok()} Connected ${c.bold(client.label)} to Plugboard ${c.dim(`(${command.join(" ")})`)}.${restart}${saved ? `\n  ${c.dim(`Backup of the previous config: ${saved}`)}` : ""}`,
		{ client: name, connected: !undo, command, backup: saved },
	);
	return 0;
}
