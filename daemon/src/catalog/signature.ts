import type { CatalogTool } from "./types.ts";

/**
 * `linear__list_issues(team, query?, limit?, …)`: the id and its parameters, required ones first,
 * optional ones marked, cut after `maxParams` so wide schemas stay short in listings and search
 * results. Full types come from declarations.
 */
export function toolSignature(tool: CatalogTool, maxParams = 6): string {
	const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
	const required = new Set(Array.isArray(tool.inputSchema.required) ? (tool.inputSchema.required as string[]) : []);
	const names = Object.keys(properties).sort((a, b) => Number(required.has(b)) - Number(required.has(a)));
	const params = names.slice(0, maxParams).map((name) => (required.has(name) ? name : `${name}?`));
	if (names.length > maxParams) params.push("…");
	return `${tool.id}(${params.join(", ")})`;
}
