import type { CatalogTool } from "./types.ts";

/**
 * The fields a call must give. A field the schema lists as required but gives a default is filled
 * in by the server (schema generators often mark defaulted fields required), so it is optional here.
 */
export function requiredFields(schema: Record<string, unknown>): string[] {
	const properties = (schema.properties ?? {}) as Record<string, unknown>;
	const required = Array.isArray(schema.required) ? (schema.required as unknown[]).filter((key): key is string => typeof key === "string") : [];
	return required.filter((key) => {
		const prop = properties[key];
		return !(prop && typeof prop === "object" && "default" in prop);
	});
}

/** The schema with defaulted fields optional, for declarations; the same object when nothing changes. */
export function withDefaultsOptional(schema: Record<string, unknown>): Record<string, unknown> {
	if (!Array.isArray(schema.required)) return schema;
	const required = requiredFields(schema);
	return required.length === schema.required.length ? schema : { ...schema, required };
}

/**
 * `linear__list_issues(team, query?, limit?, …)`: the id and its parameters, required ones first,
 * optional ones marked, cut after `maxParams` so wide schemas stay short in listings and search
 * results. Full types come from declarations.
 */
export function toolSignature(tool: CatalogTool, maxParams = 6): string {
	const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
	const required = new Set(requiredFields(tool.inputSchema));
	const names = Object.keys(properties).sort((a, b) => Number(required.has(b)) - Number(required.has(a)));
	const params = names.slice(0, maxParams).map((name) => (required.has(name) ? name : `${name}?`));
	if (names.length > maxParams) params.push("…");
	return `${tool.id}(${params.join(", ")})`;
}
