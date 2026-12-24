import { requiredFields } from "../catalog/signature.ts";
import type { CatalogTool } from "../catalog/types.ts";

/**
 * Checks a call's arguments against the tool's input schema before it is sent, and says what to
 * change in the words a script author needs: the argument, the type it takes, and the closest
 * name when one is misspelled. Only the top level, and only what the schema states plainly, so a
 * call the server would accept is never refused here.
 */

type Prop = { type?: unknown; enum?: unknown[]; description?: string };

function typeName(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	if (typeof value === "number") return Number.isInteger(value) ? "a whole number" : "a number";
	return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

function fits(value: unknown, type: string): boolean {
	switch (type) {
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "array":
			return Array.isArray(value);
		case "object":
			return typeof value === "object" && value !== null && !Array.isArray(value);
		case "null":
			return value === null;
		default:
			return true;
	}
}

function distance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let previous = row[0] as number;
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const kept = row[j] as number;
			row[j] = Math.min((row[j] as number) + 1, (row[j - 1] as number) + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
			previous = kept;
		}
	}
	return row[b.length] as number;
}

/** The known name closest to `name`, if it is close: a typo, a case slip, or `teamId` for `team_id`. */
function closest(name: string, known: string[]): string | undefined {
	const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
	const exact = known.find((other) => plain(other) === plain(name));
	if (exact) return exact;
	const scored = known.map((other) => ({ other, d: distance(name.toLowerCase(), other.toLowerCase()) })).sort((a, b) => a.d - b.d)[0];
	return scored && scored.d <= Math.max(1, Math.floor(name.length / 4)) ? scored.other : undefined;
}

function expected(prop: Prop): string {
	const types = Array.isArray(prop.type) ? (prop.type as string[]) : typeof prop.type === "string" ? [prop.type] : [];
	return types.map((type) => (type === "integer" ? "a whole number" : type === "array" || type === "object" ? `an ${type}` : `a ${type}`)).join(" or ");
}

/** `value` as one of `types`, when the conversion loses nothing; otherwise undefined. */
function converted(value: unknown, types: string[], items: Prop | undefined): unknown {
	for (const type of types) {
		if (type === "string" && (typeof value === "number" || typeof value === "boolean")) return String(value);
		if ((type === "number" || type === "integer") && typeof value === "string" && value.trim() !== "" && String(Number(value)) === value.trim() && fits(Number(value), type)) return Number(value);
		if (type === "boolean" && (value === "true" || value === "false")) return value === "true";
		if (type === "array" && value !== null && ["string", "number", "boolean"].includes(typeof value) && typeof items?.type === "string" && fits(value, items.type)) return [value];
	}
	return undefined;
}

/**
 * The arguments with top-level values of the wrong type converted where nothing is lost: `50` for a string,
 * `"50"` for a number, one value for a list of them. The same object when nothing changed. A value outside
 * an enum stays as it was, for checkArgs to explain.
 */
export function convertArgs(tool: CatalogTool, args: unknown): unknown {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
	const props = (tool.inputSchema as { properties?: Record<string, Prop & { items?: Prop }> }).properties ?? {};
	let out: Record<string, unknown> | undefined;
	for (const [key, value] of Object.entries(args)) {
		const prop = Object.hasOwn(props, key) ? props[key] : undefined;
		const types = Array.isArray(prop?.type) ? (prop.type as string[]) : typeof prop?.type === "string" ? [prop.type] : [];
		if (!prop || value === undefined || !types.length || types.some((type) => fits(value, type))) continue;
		const next = converted(value, types, prop.items);
		const allowed = Array.isArray(next) ? prop.items?.enum : prop.enum;
		if (next === undefined || (allowed?.length && !allowed.includes(Array.isArray(next) ? next[0] : next))) continue;
		out ??= { ...args };
		out[key] = next;
	}
	return out ?? args;
}

/** Why these arguments won't work, or undefined. */
export function checkArgs(tool: CatalogTool, args: unknown): string | undefined {
	const schema = tool.inputSchema as { properties?: Record<string, Prop>; required?: unknown; additionalProperties?: unknown; type?: unknown };
	if (schema.type !== undefined && schema.type !== "object") return undefined;
	const [space, short] = tool.id.includes("__") ? [tool.id.slice(0, tool.id.indexOf("__")), tool.id.slice(tool.id.indexOf("__") + 2)] : ["", tool.id];
	const name = space ? `tools.${space}.${short}` : tool.id;
	if (args === undefined || args === null) args = {};
	if (typeof args !== "object" || Array.isArray(args)) return `${name} takes one object of arguments, not ${typeOf(args)}.`;
	const given = args as Record<string, unknown>;
	const props = schema.properties ?? {};
	const known = Object.keys(props);
	const required = requiredFields(tool.inputSchema);
	const problems: string[] = [];
	const unknown = Object.keys(given).filter((key) => !(key in props));
	for (const key of required) {
		if (given[key] !== undefined) continue;
		const typo = unknown.find((other) => closest(other, [key]) === key);
		const prop = props[key] ?? {};
		problems.push(`missing ${JSON.stringify(key)}${expected(prop) ? ` (${expected(prop)})` : ""}${typo ? `; you passed ${JSON.stringify(typo)}, did you mean ${JSON.stringify(key)}?` : ""}`);
	}
	if (schema.additionalProperties === false || known.length > 0) {
		for (const key of unknown) {
			if (problems.some((problem) => problem.includes(`you passed ${JSON.stringify(key)}`))) continue;
			const guess = closest(key, known);
			// Unknown names are refused only when the schema says so, or when they are plainly a typo.
			if (schema.additionalProperties === false || guess) problems.push(`unknown argument ${JSON.stringify(key)}${guess ? `; did you mean ${JSON.stringify(guess)}?` : ""}`);
		}
	}
	for (const [key, value] of Object.entries(given)) {
		const prop = props[key];
		if (!prop || value === undefined) continue;
		const types = Array.isArray(prop.type) ? (prop.type as string[]) : typeof prop.type === "string" ? [prop.type] : [];
		if (types.length && !types.some((type) => fits(value, type))) {
			const shown = typeof value === "string" ? ` (${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)})` : "";
			problems.push(`${JSON.stringify(key)} should be ${expected(prop)}, not ${typeName(value)}${shown}`);
			continue;
		}
		if (Array.isArray(prop.enum) && prop.enum.length && !prop.enum.some((option) => option === value)) {
			problems.push(`${JSON.stringify(key)} must be one of ${prop.enum.slice(0, 12).map((option) => JSON.stringify(option)).join(", ")}${prop.enum.length > 12 ? ", …" : ""}`);
		}
	}
	if (problems.length === 0) return undefined;
	const takes = known.length ? ` It takes { ${known.slice(0, 12).map((key) => `${key}${required.includes(key) ? "" : "?"}`).join(", ")}${known.length > 12 ? ", …" : ""} }; describe shows the types.` : "";
	return `Not sent: ${name}: ${problems.join("; ")}.${takes}`;
}

function typeOf(value: unknown): string {
	return typeName(value);
}
