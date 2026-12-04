import { randomInt } from "node:crypto";
import { watch } from "node:fs";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { applyEdits, type FormattingOptions, modify, type ParseError, parse, printParseErrorCode } from "jsonc-parser";
import { type ValidationResult, validateConfig } from "./validate.ts";

/** `PLUG_CONFIG` overrides the location (tests, alternate setups). */
export function configPath(env: Record<string, string | undefined> = process.env): string {
	return env.PLUG_CONFIG ?? join(homedir(), ".config", "plugboard", "config.jsonc");
}

const TEMPLATE = `// Plugboard config. Edit by hand or with \`plug add\` / \`plug rm\`; comments are kept.
// Each server is a URL (remote) or a command (local). Secrets: "\${secret:NAME}" (plug secret set NAME).
{
	"servers": {}
}
`;

const FORMAT: FormattingOptions = { insertSpaces: false, tabSize: 1, eol: "\n" };

export interface LoadedConfig extends ValidationResult {
	path: string;
	/** The raw text, for edits that keep comments. Empty when the file does not exist yet. */
	text: string;
	exists: boolean;
}

export class ConfigError extends Error {
	constructor(readonly path: string, readonly problems: string[]) {
		super(`Invalid config ${path}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
		this.name = "ConfigError";
	}
}

function lineAndColumn(text: string, offset: number): string {
	const before = text.slice(0, offset).split("\n");
	return `line ${before.length}, column ${(before.at(-1)?.length ?? 0) + 1}`;
}

/** Parse and validate. Syntax errors and validation errors both land in `errors`. */
export function parseConfig(text: string, path = configPath()): LoadedConfig {
	const parseErrors: ParseError[] = [];
	const raw = text.trim() ? parse(text, parseErrors, { allowTrailingComma: true, disallowComments: false }) : {};
	if (parseErrors.length > 0) {
		const errors = parseErrors.map((e) => `${printParseErrorCode(e.error)} at ${lineAndColumn(text, e.offset)}`);
		return { ...validateConfig({}), errors, path, text, exists: true };
	}
	return { ...validateConfig(raw), path, text, exists: true };
}

export async function loadConfig(path = configPath()): Promise<LoadedConfig> {
	const file = Bun.file(path);
	if (!(await file.exists())) return { ...parseConfig("", path), exists: false };
	const loaded = parseConfig(await file.text(), path);
	const mode = (await stat(path)).mode & 0o777;
	// The file can name commands to run (stdio servers, ${cmd:…}); others must not be able to edit it.
	if (mode & 0o022) loaded.warnings.push(`${path} is writable by other users (mode ${mode.toString(8)}); run: chmod 600 "${path}"`);
	return loaded;
}

/** Load and fail on errors. A config without a port is given one first (see ensurePort). */
export async function requireConfig(path = configPath()): Promise<LoadedConfig> {
	const loaded = await ensurePort(path);
	if (loaded.errors.length > 0) throw new ConfigError(path, loaded.errors);
	return loaded;
}

/**
 * Where Plugboard's port comes from: high, and below the ports macOS lends to outgoing connections
 * (49152 and up), so a passing connection can't be holding it when the daemon starts.
 */
export const PORT_RANGE = { min: 30_000, max: 49_151 } as const;

/** The port written in the file, if any (validation reports a bad one). */
function writtenPort(text: string): unknown {
	const raw = text.trim() ? (parse(text, [], { allowTrailingComma: true }) as Record<string, unknown> | undefined) : undefined;
	return raw?.port;
}

function portFree(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = createServer();
		probe.once("error", () => resolve(false));
		probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
	});
}

/** A random port in PORT_RANGE that nothing listens on right now. */
export async function pickPort(): Promise<number> {
	for (let attempt = 0; attempt < 50; attempt++) {
		const port = randomInt(PORT_RANGE.min, PORT_RANGE.max + 1);
		if (await portFree(port)) return port;
	}
	throw new Error(`No free port between ${PORT_RANGE.min} and ${PORT_RANGE.max}. Set "port" in the config.`);
}

/**
 * Each Plugboard has a port of its own: a random free one, picked once and written to the config
 * (created if missing). The daemon, the CLI, the app, and the OAuth redirect URI registered with each
 * provider all read it from there, so it never changes by itself. A file with errors is left alone.
 */
export async function ensurePort(path = configPath()): Promise<LoadedConfig> {
	const loaded = await loadConfig(path);
	if (loaded.errors.length > 0 || (loaded.exists && writtenPort(loaded.text) !== undefined)) return loaded;
	const port = await pickPort();
	// Another process may have written one meanwhile: the first one stays.
	return editConfig(path, (text) => (writtenPort(text) !== undefined ? text : applyEdits(text, modify(text, ["port"], port, { formattingOptions: FORMAT }))));
}

async function writeAtomically(path: string, text: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.tmp`;
	await Bun.write(tmp, text);
	await chmod(tmp, 0o600);
	await rename(tmp, path);
}

/** The key that holds servers in this file: `servers`, or `mcpServers` in pasted configs. */
function serversKey(text: string): "servers" | "mcpServers" {
	const raw = text.trim() ? (parse(text, [], { allowTrailingComma: true }) as Record<string, unknown> | undefined) : undefined;
	return raw && "mcpServers" in raw && !("servers" in raw) ? "mcpServers" : "servers";
}

/**
 * Apply one edit to the file, keeping comments and formatting, then re-validate. Refuses to write a
 * file that would not validate, so a bad `plug add` cannot break a working setup.
 */
export async function editConfig(path: string, change: (text: string) => string): Promise<LoadedConfig> {
	return withLock(path, async () => {
		const file = Bun.file(path);
		const before = (await file.exists()) ? await file.text() : TEMPLATE;
		const after = change(before);
		const loaded = parseConfig(after, path);
		if (loaded.errors.length > 0) throw new ConfigError(path, loaded.errors);
		await writeAtomically(path, after);
		return loaded;
	});
}

/** A lock older than this was left by a process that died mid-edit (an edit takes milliseconds). */
const STALE_LOCK_MS = 5_000;

/**
 * One edit at a time, across processes (the daemon, each `plug` command): two agents turning off two
 * tools at once must both land, not have the second write the file the first had read.
 */
async function withLock<T>(path: string, work: () => Promise<T>): Promise<T> {
	const lock = `${path}.lock`;
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + 15_000;
	for (;;) {
		try {
			await (await open(lock, "wx", 0o600)).close();
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const since = await stat(lock).then((info) => Date.now() - info.mtimeMs, () => 0);
			// A stale lock that can't be removed is waited on like a live one: never retried without a pause.
			if (since > STALE_LOCK_MS && (await unlink(lock).then(() => true, () => false))) continue;
			if (Date.now() > deadline) throw new Error(`Another edit of ${path} is taking too long (${lock}).`);
			await Bun.sleep(10 + Math.random() * 20);
		}
	}
	try {
		return await work();
	} finally {
		await unlink(lock).catch(() => {});
	}
}

export function setServer(path: string, name: string, entry: Record<string, unknown>): Promise<LoadedConfig> {
	return editConfig(path, (text) => applyEdits(text, modify(text, [serversKey(text), name], entry, { formattingOptions: FORMAT })));
}

export function removeServer(path: string, name: string): Promise<LoadedConfig> {
	return editConfig(path, (text) => applyEdits(text, modify(text, [serversKey(text), name], undefined, { formattingOptions: FORMAT })));
}

/** Set one field of a server, or remove it with `undefined`. */
export function setServerField(path: string, name: string, field: string, value: unknown): Promise<LoadedConfig> {
	return editConfig(path, (text) => applyEdits(text, modify(text, [serversKey(text), name, field], value, { formattingOptions: FORMAT })));
}

export function setPolicyDefault(path: string, level: string): Promise<LoadedConfig> {
	return editConfig(path, (text) => applyEdits(text, modify(text, ["policy", "default"], level, { formattingOptions: FORMAT })));
}

/** Set any value by its path of keys (or remove it with `undefined`), keeping comments. The result must validate. */
export function setConfigValue(path: string, keys: string[], value: unknown): Promise<LoadedConfig> {
	return editConfig(path, (text) => applyEdits(text, modify(text, keys, value, { formattingOptions: FORMAT })));
}

export function setPolicyRule(path: string, pattern: string, level: string | undefined): Promise<LoadedConfig> {
	return editConfig(path, (text) => applyEdits(text, modify(text, ["policy", "rules", pattern], level, { formattingOptions: FORMAT })));
}

/** Call `onChange` (debounced) when the file is written. Returns a stop function. */
export function watchConfig(path: string, onChange: () => void, debounceMs = 200): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	// Watch the directory: editors and atomic writes replace the file, which ends a file watch.
	const watcher = watch(dirname(path), (_event, filename) => {
		if (filename && !path.endsWith(filename)) return;
		clearTimeout(timer);
		timer = setTimeout(onChange, debounceMs);
	});
	return () => {
		clearTimeout(timer);
		watcher.close();
	};
}
