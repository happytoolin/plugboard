/**
 * The Skills extension (`io.modelcontextprotocol/skills`, SEP-2640): a server publishes Agent Skills
 * as resources, lists them with `skills/list`, describes one with `skills/get`, and may list a
 * directory's children with `resources/directory/read`. Plugboard fork addition.
 */
import { isObject } from "./jsonrpc.ts";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** Per-skill limits every host must accept (SEP-2640 "Limits"). */
export const SKILL_MAX_FILES = 512;
export const SKILL_MAX_BYTES = 16 * 1024 * 1024;

/** One file of a skill: its URI, `sha256:<hex>` digest, and length in bytes. */
export interface SkillFile {
	uri: string;
	digest: string;
	size: number;
}

export interface SkillEntry {
	/** The skill's `SKILL.md` URI. A skill is identified by this together with its server. */
	uri: string;
	/** The `SKILL.md` frontmatter, verbatim: at least `name` and `description`. */
	frontmatter: { name: string; description: string } & Record<string, unknown>;
	/** Every file of the skill, or "dynamic" when the server can't publish stable digests. */
	resources: SkillFile[] | "dynamic";
}

export interface ListSkillsResult {
	skills: SkillEntry[];
	nextCursor?: string;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

function isSkillFile(value: unknown): value is SkillFile {
	return isObject(value) && typeof value.uri === "string" && typeof value.digest === "string" && DIGEST.test(value.digest) && Number.isSafeInteger(value.size) && (value.size as number) >= 0;
}

/** The shape of a skill entry: `uri`, `frontmatter` with `name` and `description`, and `resources`. */
export function isSkillEntry(value: unknown): value is SkillEntry {
	if (!isObject(value) || typeof value.uri !== "string" || !isObject(value.frontmatter)) return false;
	if (typeof value.frontmatter.name !== "string" || typeof value.frontmatter.description !== "string") return false;
	return value.resources === "dynamic" || (Array.isArray(value.resources) && value.resources.every(isSkillFile));
}

/** The skill's root: its `SKILL.md` URI without `/SKILL.md`. Undefined when the URI doesn't end so. */
export function skillRoot(uri: string): string | undefined {
	return uri.endsWith("/SKILL.md") ? uri.slice(0, -"/SKILL.md".length) : undefined;
}

/**
 * What makes a well-shaped entry one a host must not load, or undefined when it may: the URI must
 * end in `<name>/SKILL.md`, and a file list must include `SKILL.md`, stay inside the skill, name each
 * file once, and keep to the limits.
 */
export function skillEntryProblem(entry: SkillEntry): string | undefined {
	const root = skillRoot(entry.uri);
	if (!root) return `its URI ${entry.uri} doesn't end in /SKILL.md`;
	const last = root.slice(root.lastIndexOf("/") + 1);
	if (last !== entry.frontmatter.name) return `its URI ends in “${last}”, but its name is “${entry.frontmatter.name}”`;
	if (entry.resources === "dynamic") return undefined;
	const seen = new Set<string>();
	let bytes = 0;
	for (const file of entry.resources) {
		if (file.uri !== entry.uri && !file.uri.startsWith(`${root}/`)) return `it lists ${file.uri}, which is outside the skill`;
		if (file.uri.split("/").some((part) => part === ".." || part === ".")) return `it lists ${file.uri}, a path with . or ..`;
		if (seen.has(file.uri)) return `it lists ${file.uri} twice`;
		seen.add(file.uri);
		bytes += file.size;
	}
	if (!seen.has(entry.uri)) return "its file list leaves out SKILL.md";
	if (entry.resources.length > SKILL_MAX_FILES) return `it has ${entry.resources.length} files; the most a skill may have is ${SKILL_MAX_FILES}`;
	if (bytes > SKILL_MAX_BYTES) return `its files come to ${bytes} bytes; the most a skill may have is ${SKILL_MAX_BYTES} (16 MiB)`;
	return undefined;
}
