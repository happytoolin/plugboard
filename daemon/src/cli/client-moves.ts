import { chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { applyEdits, type FormattingOptions, modify, parse } from "jsonc-parser";
import { backup } from "./connect.ts";
import { writeClientFile } from "./client-file.ts";
import type { Context } from "./context.ts";

/**
 * `plug import --move`: once a server is in Plugboard, turn it off in the client it came from, so the
 * agent doesn't load it twice. Codex, Windsurf, Devin, and T3 Code have an off switch per server; the other clients
 * don't, so the entry is removed. Every changed file is backed up first, and each change is recorded
 * in moved.json (next to Plugboard's config) so `plug import --restore` can undo it.
 */

export type ClientId = "claude-code" | "cursor" | "claude-desktop" | "pi" | "windsurf" | "vscode" | "codex" | "devin" | "t3-code";

/** Where an entry sits in a client's file. */
export interface Origin {
	client: ClientId;
	label: string;
	file: string;
	format: "json" | "toml";
	/** JSON: the path to the entry. TOML: ["mcp_servers", key]. */
	path: string[];
	/** The entry's name in that client. */
	key: string;
	/** Claude Code's project scope: the project's path. */
	project?: string;
}

export type MoveAction = "disabled" | "removed";

/** Clients with an off switch keep the entry and turn it off; the rest lose it. */
export const moveAction = (client: ClientId): MoveAction => (client === "codex" || client === "windsurf" || client === "devin" || client === "t3-code" ? "disabled" : "removed");

/** The JSON clients' off switch: the field, and its value when off. */
const offSwitch = (client: ClientId): [field: "disabled" | "enabled", off: boolean] => (client === "t3-code" ? ["enabled", false] : ["disabled", true]);

export interface MoveRecord {
	id: string;
	at: string;
	/** The changes made to one file in one run share a batch. */
	batch: string;
	client: ClientId;
	label: string;
	file: string;
	format: "json" | "toml";
	path: string[];
	server: string;
	/** Its name in Plugboard. */
	plugboardName: string;
	scope: "user" | "project";
	project?: string;
	action: MoveAction;
	/** The entry as it was. May hold keys, so moved.json is private to the user, like the backups. */
	original: unknown;
	/** JSON: the entry's place among its siblings, to put it back there. */
	index?: number;
	/** TOML: the `enabled = …` line before the change, or null when there was none. */
	previousLine?: string | null;
	backup?: string;
	/** The file's hash after the batch, to tell whether it changed since. */
	afterHash: string;
}

export interface MoveRequest {
	origin: Origin;
	plugboardName: string;
}

export interface MoveOutcome {
	plugboardName: string;
	label: string;
	file: string;
	server: string;
	action: MoveAction;
	ok: boolean;
	reason?: string;
}

const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const manifestFile = (ctx: Context) => join(dirname(ctx.path), "moved.json");

export async function readManifest(ctx: Context): Promise<MoveRecord[]> {
	const handle = Bun.file(manifestFile(ctx));
	if (!(await handle.exists())) return [];
	const raw = (await handle.json().catch(() => undefined)) as { moves?: MoveRecord[] } | undefined;
	return Array.isArray(raw?.moves) ? raw.moves : [];
}

async function writeManifest(ctx: Context, moves: MoveRecord[]): Promise<void> {
	const file = manifestFile(ctx);
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	await Bun.write(file, `${JSON.stringify({ moves }, null, 2)}\n`, { mode: 0o600 });
	await chmod(file, 0o600);
}

/** The file's own indentation and line ending, so edits look like the rest of it. */
function formatting(text: string): FormattingOptions {
	const indent = /\n([ \t]+)\S/.exec(text)?.[1];
	return { insertSpaces: !indent?.startsWith("\t"), tabSize: indent && !indent.startsWith("\t") ? indent.length : 2, eol: text.includes("\r\n") ? "\r\n" : "\n" };
}

function valueAt(root: unknown, path: string[]): unknown {
	let node = root;
	for (const key of path) {
		if (typeof node !== "object" || node === null || Array.isArray(node)) return undefined;
		node = (node as Record<string, unknown>)[key];
	}
	return node;
}

const parseJson = (text: string) => parse(text, [], { allowTrailingComma: true }) as unknown;

// --- TOML ----------------------------------------------------------------------------------------

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The lines of `[mcp_servers.<key>]` up to the next table header, or undefined when it has no table of its own. */
function tomlSection(lines: string[], key: string): { header: number; end: number } | undefined {
	const name = `(?:${escapeRegex(key)}|"${escapeRegex(key)}"|'${escapeRegex(key)}')`;
	const header = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${name}\\s*\\]\\s*(?:#.*)?\\r?$`);
	const start = lines.findIndex((line) => header.test(line));
	if (start < 0) return undefined;
	let end = start + 1;
	while (end < lines.length && !/^\s*\[/.test(lines[end] as string)) end++;
	return { header: start, end };
}

const ENABLED = /^\s*enabled\s*=/;

/** Turn a Codex server off: set (or add) `enabled = false` in its table, leaving every other line as it is. */
function tomlDisable(text: string, key: string): { text: string; previousLine: string | null } | undefined {
	const lines = text.split("\n");
	const section = tomlSection(lines, key);
	if (!section) return undefined;
	const cr = (lines[section.header] as string).endsWith("\r") ? "\r" : "";
	for (let i = section.header + 1; i < section.end; i++) {
		const line = lines[i] as string;
		if (!ENABLED.test(line)) continue;
		const indent = /^\s*/.exec(line)?.[0] ?? "";
		lines[i] = `${indent}enabled = false${line.endsWith("\r") ? "\r" : ""}`;
		return { text: lines.join("\n"), previousLine: line };
	}
	lines.splice(section.header + 1, 0, `enabled = false${cr}`);
	return { text: lines.join("\n"), previousLine: null };
}

/** Undo tomlDisable: put the old `enabled` line back, or drop the one it added. */
function tomlRestore(text: string, key: string, previousLine: string | null): string | undefined {
	const lines = text.split("\n");
	const section = tomlSection(lines, key);
	if (!section) return undefined;
	for (let i = section.header + 1; i < section.end; i++) {
		if (!ENABLED.test(lines[i] as string)) continue;
		if (previousLine === null) lines.splice(i, 1);
		else lines[i] = previousLine;
		return lines.join("\n");
	}
	if (previousLine !== null) lines.splice(section.header + 1, 0, previousLine);
	return lines.join("\n");
}

// --- Moving --------------------------------------------------------------------------------------

/** Apply the moves, one backup and one write per file. A file that can't be changed is reported, not thrown. */
export async function applyMoves(ctx: Context, requests: MoveRequest[]): Promise<{ outcomes: MoveOutcome[]; backups: string[] }> {
	const outcomes: MoveOutcome[] = [];
	const backups: string[] = [];
	const records: MoveRecord[] = [];
	const byFile = new Map<string, MoveRequest[]>();
	for (const request of requests) byFile.set(request.origin.file, [...(byFile.get(request.origin.file) ?? []), request]);
	const now = new Date().toISOString();

	for (const [file, group] of byFile) {
		const fail = (reason: string) => {
			for (const { origin, plugboardName } of group) outcomes.push({ plugboardName, label: origin.label, file, server: origin.key, action: moveAction(origin.client), ok: false, reason });
		};
		let text: string;
		try {
			text = await Bun.file(file).text();
		} catch {
			fail("its config file could not be read");
			continue;
		}
		const batch = crypto.randomUUID();
		const pending: Omit<MoveRecord, "backup" | "afterHash">[] = [];
		const done: MoveOutcome[] = [];
		for (const { origin, plugboardName } of group) {
			const action = moveAction(origin.client);
			const base = {
				id: crypto.randomUUID(),
				at: now,
				batch,
				client: origin.client,
				label: origin.label,
				file,
				format: origin.format,
				path: origin.path,
				server: origin.key,
				plugboardName,
				scope: origin.project ? ("project" as const) : ("user" as const),
				...(origin.project ? { project: origin.project } : {}),
				action,
			};
			const outcome: MoveOutcome = { plugboardName, label: origin.label, file, server: origin.key, action, ok: true };
			if (origin.format === "toml") {
				const original = (valueAt(Bun.TOML.parse(text), origin.path) as unknown) ?? null;
				const edited = tomlDisable(text, origin.key);
				if (!edited) {
					done.push({ ...outcome, ok: false, reason: `no [mcp_servers.${origin.key}] table in ${file}; turn it off there by hand` });
					continue;
				}
				text = edited.text;
				pending.push({ ...base, original, previousLine: edited.previousLine });
			} else {
				const root = parseJson(text);
				const original = valueAt(root, origin.path);
				if (original === undefined) {
					done.push({ ...outcome, ok: false, reason: "the entry is no longer there" });
					continue;
				}
				const parent = valueAt(root, origin.path.slice(0, -1));
				const index = parent && typeof parent === "object" ? Object.keys(parent).indexOf(origin.key) : undefined;
				const options = { formattingOptions: formatting(text) };
				const [field, off] = offSwitch(origin.client);
				text = applyEdits(text, action === "disabled" ? modify(text, [...origin.path, field], off, options) : modify(text, origin.path, undefined, options));
				pending.push({ ...base, original, ...(index !== undefined && index >= 0 ? { index } : {}) });
			}
			done.push(outcome);
		}
		if (pending.length > 0) {
			const saved = await backup(ctx, group[0]?.origin.client ?? "client", file);
			if (saved) backups.push(saved);
			await writeClientFile(file, text);
			const afterHash = hash(text);
			for (const record of pending) records.push({ ...record, afterHash, ...(saved ? { backup: saved } : {}) });
		}
		outcomes.push(...done);
	}
	if (records.length > 0) await writeManifest(ctx, [...(await readManifest(ctx)), ...records]);
	return { outcomes, backups };
}

// --- Restoring -----------------------------------------------------------------------------------

export interface RestoreOutcome {
	plugboardName: string;
	label: string;
	file: string;
	server: string;
	action: "enabled" | "restored";
	ok: boolean;
	reason?: string;
}

/** Undo recorded moves (all, or those named by Plugboard name or client name). Plugboard's own config is left alone. */
export async function restoreMoves(ctx: Context, names: string[]): Promise<{ outcomes: RestoreOutcome[]; backups: string[]; unknown: string[] }> {
	const manifest = await readManifest(ctx);
	const wanted = names.length === 0 ? manifest : manifest.filter((record) => names.includes(record.plugboardName) || names.includes(record.server));
	const unknown = names.filter((name) => !manifest.some((record) => record.plugboardName === name || record.server === name));
	const outcomes: RestoreOutcome[] = [];
	const backups: string[] = [];
	const finished = new Set<string>();
	const byFile = new Map<string, MoveRecord[]>();
	for (const record of wanted) byFile.set(record.file, [...(byFile.get(record.file) ?? []), record]);

	for (const [file, group] of byFile) {
		const result = (record: MoveRecord, ok: boolean, reason?: string): RestoreOutcome => ({
			plugboardName: record.plugboardName,
			label: record.label,
			file,
			server: record.server,
			action: record.action === "disabled" ? "enabled" : "restored",
			ok,
			...(reason ? { reason } : {}),
		});
		const handle = Bun.file(file);
		const before = (await handle.exists()) ? await handle.text() : undefined;
		if (before === undefined && group.some((record) => record.format === "toml" || record.action === "disabled")) {
			for (const record of group) outcomes.push(result(record, false, "its config file is gone"));
			continue;
		}
		let text = before ?? "{}\n";

		// Unchanged since one whole batch was applied: put the backup back, byte for byte.
		const batches = new Set(group.map((record) => record.batch));
		const whole = batches.size === 1 && manifest.filter((record) => record.file === file).every((record) => group.includes(record));
		const first = group[0] as MoveRecord;
		if (whole && before !== undefined && hash(before) === first.afterHash && first.backup && (await Bun.file(first.backup).exists())) {
			text = await Bun.file(first.backup).text();
			for (const record of group) {
				outcomes.push(result(record, true));
				finished.add(record.id);
			}
		} else {
			for (const record of [...group].reverse()) {
				if (record.format === "toml") {
					const edited = tomlRestore(text, record.server, record.previousLine ?? null);
					if (edited === undefined) outcomes.push(result(record, false, `no [mcp_servers.${record.server}] table any more`));
					else {
						text = edited;
						outcomes.push(result(record, true));
						finished.add(record.id);
					}
					continue;
				}
				const options = { formattingOptions: formatting(text) };
				if (record.action === "disabled") {
					if (valueAt(parseJson(text), record.path) === undefined) {
						outcomes.push(result(record, false, "the entry is no longer there"));
						continue;
					}
					const [field] = offSwitch(record.client);
					const was = (record.original as Record<string, unknown> | null)?.[field];
					text = applyEdits(text, modify(text, [...record.path, field], was, options));
				} else {
					if (valueAt(parseJson(text), record.path) !== undefined) {
						outcomes.push(result(record, false, "an entry by that name is already there; left it alone"));
						finished.add(record.id);
						continue;
					}
					const index = record.index;
					text = applyEdits(text, modify(text, record.path, record.original, { ...options, ...(index !== undefined ? { getInsertionIndex: () => index } : {}) }));
				}
				outcomes.push(result(record, true));
				finished.add(record.id);
			}
		}
		if (text !== before) {
			const saved = await backup(ctx, first.client, file);
			if (saved) backups.push(saved);
			await writeClientFile(file, text);
		}
	}
	if (finished.size > 0) await writeManifest(ctx, manifest.filter((record) => !finished.has(record.id)));
	return { outcomes, backups, unknown };
}
