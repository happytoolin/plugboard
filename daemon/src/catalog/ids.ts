const SEPARATORS = /[-_. ]+/;

/** Upstream names become JavaScript identifiers so scripts can write `tools.<id>(args)`. */
function identifier(text: string): string {
	const safe = text.replace(/[^A-Za-z0-9_$]/g, "_");
	return /^[0-9]/.test(safe) ? `_${safe}` : safe;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Drops a leading copy of the server name from a tool name (`aws___list_regions` on `aws`), because
 * the id already carries the server. Keeps the name whole when nothing would remain.
 */
function shortName(server: string, toolName: string): string {
	const parts = server.split(SEPARATORS).filter(Boolean);
	if (parts.length === 0) return toolName;
	const prefix = new RegExp(`^${parts.map(escapeRegExp).join("[-_. ]+")}[-_. ]+`, "i");
	const rest = toolName.replace(prefix, "");
	return rest.length > 0 ? rest : toolName;
}

/**
 * A tool id pattern written the way ids are built, so a server's own name works in it:
 * `microsoft-learn__*` becomes `microsoft_learn__*`, which matches `microsoft_learn__docs_search`.
 */
export function idPattern(pattern: string): string {
	return pattern.trim().replace(/[^A-Za-z0-9_$*]/g, "_");
}

/** `${server}__${short}`, with `_2`, `_3`, … appended until it is not in `taken`. */
export function toolId(server: string, toolName: string, taken: ReadonlySet<string>): string {
	const base = `${identifier(server)}__${identifier(shortName(server, toolName))}`;
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) {
		const candidate = `${base}_${n}`;
		if (!taken.has(candidate)) return candidate;
	}
}
