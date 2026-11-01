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
	return `declare const tools: {\n${body.join("\n")}\n};`;
}
