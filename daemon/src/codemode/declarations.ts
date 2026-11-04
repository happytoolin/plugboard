import { type CodemodeTool, renderDeclarations } from "@earendil-works/pi-codemode";

/**
 * TypeScript declarations in the form scripts read best: one namespace per server,
 * `tools.linear.list_issues(args)`. pi-codemode renders each tool (doc comment, parameter and
 * result types); this regroups them. The flat form `tools.linear__list_issues` still works.
 */

/** JSON Schema keywords that only describe or constrain: a result type shows fields and types. */
const RESULT_NOISE = new Set(["description", "title", "examples", "example", "format", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "pattern", "minItems", "maxItems", "uniqueItems", "default", "$comment", "deprecated", "readOnly", "writeOnly"]);
const MAX_RESULT_DEPTH = 12;

/**
 * A result type as scripts need it: its fields and their types, without each field's docs or
 * limits (an integer is a number). A server's documented result type otherwise costs as much as
 * its arguments, on every search and describe; the argument docs are what get calls right.
 */
export function resultShape(schema: unknown, depth = 0): unknown {
	if (depth > MAX_RESULT_DEPTH || schema === null || typeof schema !== "object") return schema;
	if (Array.isArray(schema)) return schema.map((item) => resultShape(item, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (RESULT_NOISE.has(key)) continue;
		if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
			out[key] = Object.fromEntries(Object.entries(value).map(([name, property]) => [name, resultShape(property, depth + 1)]));
		} else if (key === "type") {
			out[key] = value === "integer" ? "number" : Array.isArray(value) ? value.map((t) => (t === "integer" ? "number" : t)) : value;
		} else out[key] = resultShape(value, depth + 1);
	}
	return out;
}

/** One tool's member text from pi-codemode, without the surrounding `declare const tools: {…};`. */
function member(tool: CodemodeTool): string {
	const shown = tool.outputSchema ? { ...tool, outputSchema: resultShape(tool.outputSchema) as CodemodeTool["outputSchema"] } : tool;
	const lines = renderDeclarations({ tools: [shown] }).split("\n");
	return lines.slice(1, -1).join("\n");
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

export function declareTools(tools: readonly CodemodeTool[]): string {
	const spaces = new Map<string, string[]>();
	const flat: string[] = [];
	for (const tool of tools) {
		const at = tool.name.indexOf("__");
		const space = at > 0 ? tool.name.slice(0, at) : "";
		const short = at > 0 ? tool.name.slice(at + 2) : "";
		const text = member(tool);
		if (!space || !IDENTIFIER.test(space) || !IDENTIFIER.test(short)) {
			flat.push(text);
			continue;
		}
		// The member starts with its doc comment, then `  <id>(args: …`: rename it and indent one level.
		const renamed = text.replace(new RegExp(`^(\\s*)${tool.name}\\(`, "m"), `$1${short}(`);
		const list = spaces.get(space) ?? [];
		list.push(renamed.replace(/^/gm, "  "));
		spaces.set(space, list);
	}
	const body = [...[...spaces].map(([space, members]) => `  ${space}: {\n${members.join("\n")}\n  };`), ...flat];
	return hoistRepeatedTypes(`declare const tools: {\n${body.join("\n")}\n};`);
}

/** An object type with no objects inside, long enough to be worth naming, where a type goes. */
const INLINE_OBJECT = /(?<=[\w$]\??: |<|\| )\{ [^{}\n]{30,} \}/g;
const MIN_REPEATS = 3;
/** Doc comment lines: their text is the server's, never rewritten. */
const COMMENT = /^\s*(\/\/|\/\*\*?|\*)/;

/**
 * Names an inline object type that repeats (a server's 24 date filters each spelling out
 * `{ operator?: "<" | ">" | …; value?: number; }`): `type T1 = …;` once, then `T1` at each use.
 */
export function hoistRepeatedTypes(text: string): string {
	const lines = text.split("\n");
	const code = (line: string) => !COMMENT.test(line);
	const counts = new Map<string, number>();
	for (const line of lines.filter(code)) for (const match of line.matchAll(INLINE_OBJECT)) counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
	const repeated = [...counts].filter(([, n]) => n >= MIN_REPEATS).map(([type]) => type);
	if (repeated.length === 0) return text;
	const aliases: string[] = [];
	const names = new Map<string, string>();
	repeated.forEach((type, i) => {
		let name = `T${i + 1}`;
		while (new RegExp(`\\b${name}\\b`).test(text)) name = `_${name}`;
		aliases.push(`type ${name} = ${type};`);
		names.set(type, name);
	});
	const out = lines.map((line) => (code(line) ? line.replace(INLINE_OBJECT, (type) => names.get(type) ?? type) : line));
	return `${aliases.join("\n")}\n${out.join("\n")}`;
}
