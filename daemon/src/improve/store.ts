import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { validPath } from "./fields.ts";

/**
 * What agents propose to make tools work better, and what the user approved: notes on a tool,
 * recipes (saved scripts), and views (the fields a direct call returns). Plugboard does no AI work
 * here. Agents write proposals; nothing takes effect until the user approves it (`plug improve`).
 *
 * Kept in improvements.json next to the config: like the config, it is the user's, and approved
 * items change what agents see. Read again whenever the file changes, so the daemon and the CLI
 * share it.
 */

export const RECIPES_SERVER = "recipes";

const MAX_NOTE = 600;
const MAX_NOTES_PER_TOOL = 5;
const MAX_CODE = 20_000;
const MAX_FIELDS = 60;
const MAX_PENDING = 100;
const RECIPE_NAME = /^[a-z][a-z0-9_]{0,47}$/;

interface Base {
	id: string;
	status: "pending" | "approved";
	/** The agent that proposed it (MCP client name), or "cli". */
	by: string;
	/** The agent's reason, shown to the user as the agent's words. */
	reason?: string;
	createdAt: number;
	approvedAt?: number;
}

export interface Note extends Base {
	kind: "note";
	tool: string;
	text: string;
	/** The tool's hash when approved: a later change to the tool marks the note as possibly outdated. */
	toolHash?: string;
}

export interface Recipe extends Base {
	kind: "recipe";
	/** Called as `recipes.<name>(args)` or `tools.recipes__<name>(args)`. */
	name: string;
	description: string;
	/** JSON Schema of the single argument. */
	params: Record<string, unknown>;
	/** The body of an async function with `args` in scope; calls tools like any script. */
	code: string;
	/** Tool ids the code calls, found in the code when proposed. */
	uses: string[];
	/** A proposal to change an approved recipe: the id it replaces once approved. */
	replaces?: string;
	/** A proposal to remove the approved recipe of this name (its fields are a copy of that one). */
	remove?: true;
}

export interface View extends Base {
	kind: "view";
	tool: string;
	/** Field paths to keep, e.g. `issues[].title`. */
	fields: string[];
	toolHash?: string;
}

export type Improvement = Note | Recipe | View;
export type ImprovementKind = Improvement["kind"];

export type Proposal =
	| { kind: "note"; tool: string; text: string; reason?: string }
	| { kind: "recipe"; name: string; description?: string; params?: Record<string, unknown>; code?: string; remove?: boolean; reason?: string }
	| { kind: "view"; tool: string; fields: string[]; reason?: string };

/** What a store needs to check proposals: which tools exist. */
export interface ToolLookup {
	exists(id: string): boolean;
	hash(id: string): string | undefined;
}

export class ImprovementError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ImprovementError";
	}
}

export function improvementsPath(configPath: string): string {
	return join(dirname(configPath), "improvements.json");
}

const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => unknown;

/**
 * Tool ids a script calls: `tools.<id>(…)`, `tools["<id>"]`, by server as scripts may write them
 * (`tools.<server>.<tool>`, `tools["<server>"]["<tool>"]`), and `recipes.<name>` as `recipes__<name>`.
 */
export function toolsUsed(code: string): string[] {
	const found = new Set<string>();
	const key = String.raw`(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(["'\`])([^"'\`]+)\2\s*\])`;
	const access = new RegExp(String.raw`\btools\s*${key}(?:\s*${key.replace("\\2", "\\5")})?`, "g");
	for (const match of code.matchAll(access)) {
		const first = (match[1] ?? match[3]) as string;
		const second = match[4] ?? match[6];
		found.add(second !== undefined && !first.includes("__") ? `${first}__${second}` : first);
	}
	for (const match of code.matchAll(/\brecipes\s*\.\s*([A-Za-z_$][\w$]*)/g)) found.add(`${RECIPES_SERVER}__${match[1]}`);
	return [...found].sort();
}

/**
 * Characters that change how text looks on a terminal or in an editor without showing themselves:
 * control codes other than tab and newline, and bidirectional overrides. Proposals are read by the
 * user before approval, so none may hide part of a note or a recipe.
 */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

/** Text with hidden characters shown as escapes, for showing anything read from the file. */
export function printable(text: string): string {
	return text.replace(new RegExp(HIDDEN.source, "g"), (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`);
}

/** A reference to `tools` or `recipes` that isn't `.name` or `["name"]`, if there is one. */
function computedAccess(code: string): string | undefined {
	for (const match of code.matchAll(/\b(tools|recipes)\b/g)) {
		const at = match.index ?? 0;
		const after = code.slice(at + match[0].length);
		if (/^\s*\.\s*[A-Za-z_$][\w$]*/.test(after) || /^\s*\[\s*(["'])[^"'`]+\1\s*\]/.test(after)) continue;
		// In a comment or a string on its line, the word is only text.
		const line = code.slice(code.lastIndexOf("\n", at) + 1, at);
		if (line.includes("//") || (line.split(/["'`]/).length - 1) % 2 === 1) continue;
		return `${match[0]}${after.split("\n")[0]?.slice(0, 12) ?? ""}`;
	}
	return undefined;
}

function clean(text: unknown, field: string, max: number): string {
	if (typeof text !== "string" || !text.trim()) throw new ImprovementError(`${field} is required.`);
	if (HIDDEN.test(text)) throw new ImprovementError(`${field} has control or direction characters; use plain text.`);
	const value = text.trim();
	if (value.length > max) throw new ImprovementError(`${field} is too long (${value.length} characters; at most ${max}). Keep it short.`);
	return value;
}

function reasonOf(reason: unknown): string | undefined {
	return typeof reason === "string" && reason.trim() ? printable(reason.trim()).slice(0, 300) : undefined;
}

function isItem(value: unknown): value is Improvement {
	if (!value || typeof value !== "object") return false;
	const item = value as Record<string, unknown>;
	if (typeof item.id !== "string" || (item.status !== "pending" && item.status !== "approved")) return false;
	if (item.kind === "note") return typeof item.tool === "string" && typeof item.text === "string";
	if (item.kind === "view") return typeof item.tool === "string" && Array.isArray(item.fields);
	if (item.kind === "recipe") return typeof item.name === "string" && typeof item.code === "string" && Array.isArray(item.uses);
	return false;
}

export class Improvements {
	private cache: { stamp: string; items: Improvement[] } | undefined;
	private queue: Promise<unknown> = Promise.resolve();
	/** Problems reading the file, for `plug doctor` and `plug improve`. */
	problem: string | undefined;

	constructor(readonly path: string) {}

	/** Changes whenever the file does (size and modification time). */
	stamp(): string {
		try {
			const info = statSync(this.path);
			return `${info.mtimeMs}:${info.size}`;
		} catch {
			return "none";
		}
	}

	all(): Improvement[] {
		const stamp = this.stamp();
		if (this.cache?.stamp === stamp) return this.cache.items;
		let items: Improvement[] = [];
		this.problem = undefined;
		if (stamp !== "none") {
			try {
				const raw = JSON.parse(readFileSync(this.path, "utf8")) as { items?: unknown[] };
				items = (raw.items ?? []).filter(isItem);
			} catch (error) {
				this.problem = `${this.path} could not be read: ${error instanceof Error ? error.message : String(error)}`;
			}
		}
		this.cache = { stamp, items };
		return items;
	}

	get(id: string): Improvement | undefined {
		const items = this.all();
		return items.find((item) => item.id === id) ?? (id.length >= 4 ? only(items.filter((item) => item.id.startsWith(id))) : undefined);
	}

	approved(): Improvement[] {
		return this.all().filter((item) => item.status === "approved");
	}

	pending(): Improvement[] {
		return this.all().filter((item) => item.status === "pending");
	}

	notesFor(toolId: string): Note[] {
		return this.approved().filter((item): item is Note => item.kind === "note" && item.tool === toolId);
	}

	viewFor(toolId: string): View | undefined {
		return this.approved().find((item): item is View => item.kind === "view" && item.tool === toolId);
	}

	recipes(): Recipe[] {
		return this.approved().filter((item): item is Recipe => item.kind === "recipe" && !item.remove);
	}

	/** Check and save a proposal as pending. Nothing changes for agents until the user approves it. */
	propose(proposal: Proposal, by: string, tools: ToolLookup): Promise<Improvement> {
		return this.locked((items) => {
			if (items.filter((item) => item.status === "pending").length >= MAX_PENDING) {
				throw new ImprovementError(`There are already ${MAX_PENDING} proposals waiting for the user. Ask them to review those first (plug improve).`);
			}
			const reason = reasonOf(proposal.reason);
			const base = { status: "pending" as const, by: printable(by).slice(0, 80) || "unknown", createdAt: Date.now(), ...(reason ? { reason } : {}) };
			let item: Improvement;
			if (proposal.kind === "note") {
				const tool = this.knownTool(proposal.tool, tools);
				const text = clean(proposal.text, "text", MAX_NOTE);
				if (items.some((other) => other.kind === "note" && other.tool === tool && other.text === text)) throw new ImprovementError(`${tool} already has this note.`);
				item = { ...base, id: newId("note"), kind: "note", tool, text };
			} else if (proposal.kind === "view") {
				const tool = this.knownTool(proposal.tool, tools);
				if (!Array.isArray(proposal.fields) || proposal.fields.length === 0) throw new ImprovementError('fields is required: the field paths to keep, e.g. ["issues[].id", "issues[].title"].');
				if (proposal.fields.length > MAX_FIELDS) throw new ImprovementError(`At most ${MAX_FIELDS} fields.`);
				const fields = [...new Set(proposal.fields.map((field) => String(field).trim()))];
				const bad = fields.filter((field) => !validPath(field) || HIDDEN.test(field));
				if (bad.length) throw new ImprovementError(`These are not field paths: ${bad.map(printable).join(", ")}. Use dots and [] for lists, e.g. "issues[].state.name".`);
				item = { ...base, id: newId("view"), kind: "view", tool, fields };
			} else {
				const name = String(proposal.name ?? "").trim();
				const current = items.find((other): other is Recipe => other.status === "approved" && other.kind === "recipe" && other.name === name);
				if (proposal.remove === true) {
					if (!current) throw new ImprovementError(`There is no approved recipe named ${name} to remove.`);
					if (items.some((other) => other.status === "pending" && other.kind === "recipe" && other.name === name && other.remove)) throw new ImprovementError(`Removing ${name} is already proposed.`);
					const { description, params, code, uses } = current;
					const removal: Recipe = { ...base, id: newId("recipe"), kind: "recipe", name, description, params, code, uses, replaces: current.id, remove: true };
					return { items: [...items, removal], result: removal };
				}
				if (!RECIPE_NAME.test(name) || name.startsWith("recipe")) {
					throw new ImprovementError('name must be lowercase letters, digits, and underscores, start with a letter, and not start with "recipe", e.g. "open_issues_with_alerts".');
				}
				const description = clean(proposal.description, "description", 500);
				const code = clean(proposal.code, "code", MAX_CODE);
				try {
					// Compiles without running, as the body of an async function: catches syntax errors and code that breaks out of it.
					new AsyncFunction("args", code);
				} catch (error) {
					throw new ImprovementError(`The code does not parse as the body of an async function: ${error instanceof Error ? error.message : String(error)}`);
				}
				// The user approves the tools a recipe calls, so every call must name its tool plainly.
				const computed = computedAccess(code);
				if (computed) throw new ImprovementError(`Call tools by name (tools.linear__list_issues(…) or tools["linear__list_issues"](…)), not through ${computed}: the user must see which tools a recipe calls.`);
				const uses = toolsUsed(code);
				const self = `${RECIPES_SERVER}__${name}`;
				const unknown = uses.filter((id) => id !== self && !tools.exists(id));
				if (unknown.length) throw new ImprovementError(`The code calls tools that don't exist: ${unknown.join(", ")}. Check the ids with search.`);
				if (uses.length === 0) throw new ImprovementError("The code calls no tools. A recipe saves a script that calls tools, e.g. await tools.linear__list_issues(args).");
				const params = proposal.params ?? { type: "object", properties: {} };
				if (typeof params !== "object" || params === null || Array.isArray(params) || (params as { type?: unknown }).type !== "object") {
					throw new ImprovementError('params must be a JSON Schema object, e.g. { "type": "object", "properties": { "team": { "type": "string" } }, "required": ["team"] }.');
				}
				if (current && current.code === code && current.description === description && JSON.stringify(current.params) === JSON.stringify(params)) throw new ImprovementError(`The approved recipe ${name} is already exactly this.`);
				item = { ...base, id: newId("recipe"), kind: "recipe", name, description, params, code, uses, ...(current ? { replaces: current.id } : {}) };
			}
			return { items: [...items, item], result: item };
		});
	}

	/** Approve: the item takes effect for every agent. A newer recipe or view replaces the old one. */
	approve(id: string, tools: ToolLookup): Promise<Improvement> {
		return this.locked((items) => {
			const item = find(items, id);
			if (item.status === "approved") return { items, result: item };
			let rest = items.filter((other) => other.id !== item.id);
			if (item.kind === "note") {
				if (!tools.exists(item.tool)) throw new ImprovementError(`${item.tool} no longer exists. Reject this note: plug improve reject ${item.id}`);
				const count = rest.filter((other) => other.status === "approved" && other.kind === "note" && other.tool === item.tool).length;
				if (count >= MAX_NOTES_PER_TOOL) throw new ImprovementError(`${item.tool} already has ${MAX_NOTES_PER_TOOL} notes. Remove one first (plug improve rm <id>).`);
			}
			if (item.kind === "view") {
				if (!tools.exists(item.tool)) throw new ImprovementError(`${item.tool} no longer exists. Reject this view: plug improve reject ${item.id}`);
				rest = rest.filter((other) => !(other.status === "approved" && other.kind === "view" && other.tool === item.tool));
			}
			if (item.kind === "recipe" && item.remove) {
				// Approving a removal takes the recipe away; the proposal itself goes too.
				return { items: rest.filter((other) => !(other.status === "approved" && other.kind === "recipe" && other.name === item.name)), result: { ...item, status: "approved" as const, approvedAt: Date.now() } };
			}
			if (item.kind === "recipe") {
				const missing = item.uses.filter((use) => use !== `${RECIPES_SERVER}__${item.name}` && !tools.exists(use));
				if (missing.length) throw new ImprovementError(`The recipe calls tools that no longer exist: ${missing.join(", ")}.`);
				rest = rest.filter((other) => !(other.status === "approved" && other.kind === "recipe" && other.name === item.name));
			}
			const hash = item.kind === "recipe" ? undefined : tools.hash(item.tool);
			const approved = { ...item, status: "approved" as const, approvedAt: Date.now(), ...(hash ? { toolHash: hash } : {}) };
			return { items: [...rest, approved], result: approved };
		});
	}

	/** Reject a pending item or remove an approved one: either way it is gone. */
	remove(id: string): Promise<Improvement> {
		return this.locked((items) => {
			const item = find(items, id);
			return { items: items.filter((other) => other.id !== item.id), result: item };
		});
	}

	private knownTool(id: unknown, tools: ToolLookup): string {
		const tool = typeof id === "string" ? id.trim() : "";
		if (!tool) throw new ImprovementError("tool is required: a tool id from search, e.g. linear__get_issue.");
		if (tool.startsWith(`${RECIPES_SERVER}__`) || tool.startsWith("plugboard__")) throw new ImprovementError("Notes and views are for MCP servers' tools, not recipes or Plugboard's own tools.");
		if (!tools.exists(tool)) throw new ImprovementError(`No tool "${tool}". Check the id with search.`);
		return tool;
	}

	/**
	 * One change at a time, across processes (the daemon, the CLI, the app's API): a queue in this
	 * process, a lock file between processes, and the file read again inside, so no change is lost
	 * and none is reported done when it isn't. A file that can't be read is never overwritten.
	 */
	private locked<T>(change: (items: Improvement[]) => { items: Improvement[]; result: T }): Promise<T> {
		const run = this.queue.then(async () => {
			await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
			const release = await lockFile(`${this.path}.lock`);
			try {
				this.cache = undefined;
				const items = this.all();
				if (this.problem) throw new ImprovementError(`${this.problem}. Fix or remove the file first.`);
				const { items: next, result } = change(items);
				if (next !== items) {
					const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
					await Bun.write(tmp, `${JSON.stringify({ version: 1, items: next }, null, "\t")}\n`);
					await chmod(tmp, 0o600);
					await rename(tmp, this.path);
					this.cache = undefined;
				}
				return result;
			} finally {
				await release();
			}
		});
		this.queue = run.catch(() => undefined);
		return run;
	}
}

/** Take a lock file, waiting up to 5 s; a lock older than 30 s was left by a crash and is taken over. */
async function lockFile(path: string): Promise<() => Promise<void>> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		try {
			const handle = await open(path, "wx", 0o600);
			await handle.close();
			return () => unlink(path).catch(() => undefined);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const age = await stat(path).then((info) => Date.now() - info.mtimeMs).catch(() => 0);
			// A stale lock that can't be removed is waited on like a live one: never retried without a pause.
			if (age > 30_000 && (await unlink(path).then(() => true, () => false))) continue;
			if (Date.now() > deadline) throw new ImprovementError(`${path} is held by another Plugboard process. Try again in a moment.`);
			await Bun.sleep(25);
		}
	}
}

function find(items: Improvement[], id: string): Improvement {
	const item = items.find((other) => other.id === id) ?? (id.length >= 4 ? only(items.filter((other) => other.id.startsWith(id))) : undefined);
	if (!item) throw new ImprovementError(`No proposal or improvement "${id}". List them with: plug improve`);
	return item;
}

function only<T>(items: T[]): T | undefined {
	return items.length === 1 ? items[0] : undefined;
}

function newId(kind: ImprovementKind): string {
	return `${kind}-${randomBytes(3).toString("hex")}`;
}
