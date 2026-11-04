import { type CodemodeTool, renderDeclarations } from "@earendil-works/pi-codemode";

/**
 * TypeScript declarations in the form scripts read best: one namespace per server,
 * `tools.linear.list_issues(args)`. pi-codemode renders each tool (doc comment, parameter and
 * result types); this regroups them. The flat form `tools.linear__list_issues` still works.
 */

/** One tool's member text from pi-codemode, without the surrounding `declare const tools: {…};`. */
function member(tool: CodemodeTool): string {
	const lines = renderDeclarations({ tools: [tool] }).split("\n");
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
