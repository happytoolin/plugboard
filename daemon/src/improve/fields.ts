/**
 * Field paths, as scripts read them and views keep them: `issues[].title`, `pageInfo.endCursor`,
 * `[].id` for a list at the top. `[]` marks a list; projecting treats lists as transparent, so
 * `issues[].title` and `issues.title` keep the same thing.
 */

const SEGMENT = /^(\[\]|[^.[\]]+(\[\])?)$/;

/** Whether a path is well formed: segments joined by dots, each `name`, `name[]`, or `[]`. */
export function validPath(path: string): boolean {
	if (!path || path.length > 200) return false;
	return path.split(".").every((segment) => SEGMENT.test(segment));
}

/** The keys along a path, without the list marks. */
function keys(path: string): string[] {
	return path
		.split(".")
		.map((segment) => segment.replace(/\[\]$/, ""))
		.filter((segment) => segment !== "");
}

interface Node {
	/** The whole value at this point is kept. */
	all: boolean;
	children: Map<string, Node>;
}

function tree(paths: readonly string[]): Node {
	const root: Node = { all: false, children: new Map() };
	for (const path of paths) {
		let node = root;
		for (const key of keys(path)) {
			let next = node.children.get(key);
			if (!next) {
				next = { all: false, children: new Map() };
				node.children.set(key, next);
			}
			node = next;
		}
		node.all = true;
	}
	return root;
}

function apply(value: unknown, node: Node): unknown {
	if (node.all) return value;
	if (Array.isArray(value)) return value.map((item) => apply(item, node));
	if (!value || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of node.children) {
		if (Object.hasOwn(value, key)) out[key] = apply((value as Record<string, unknown>)[key], child);
	}
	return out;
}

/** Keep only these fields (and everything under them). Fields that are missing are skipped. */
export function project(value: unknown, paths: readonly string[]): unknown {
	if (paths.length === 0) return value;
	return apply(value, tree(paths));
}

/** How many leaf fields a value has, counting each list item's fields once: the size of the full shape. */
export function leafPaths(value: unknown, path = "", out = new Set<string>(), depth = 0): Set<string> {
	if (depth > 8 || out.size > 500) return out;
	if (Array.isArray(value)) {
		for (const item of value.slice(0, 20)) leafPaths(item, `${path}[]`, out, depth + 1);
		if (value.length === 0) out.add(path || "[]");
		return out;
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0 && path) out.add(path);
		for (const [key, item] of entries) leafPaths(item, path ? `${path}.${key}` : key, out, depth + 1);
		return out;
	}
	out.add(path || "(value)");
	return out;
}
