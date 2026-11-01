import type { CallToolResult } from "@plugboard/mcp";
import { createSandbox } from "../codemode/sandbox.ts";

/**
 * Call hooks (PLAN.md §15a, part 3): the user's JavaScript that runs before or after one tool call,
 * in a QuickJS sandbox of its own with no network, files, or tools, for a moment at most.
 *
 * - `before` has `args` in scope. Returning an object replaces the arguments; returning nothing
 *   keeps them; `block("why")` refuses the call.
 * - `after` has `result` (the parsed value scripts would get) and `args`. Returning a value
 *   replaces the result; returning nothing keeps it; `block("why")` turns it into an error.
 */

const TIMEOUT_MS = 2_000;
const MEMORY = 64 * 1024 * 1024;
const BLOCK = "\u0000plugboard-block\u0000";

export class HookBlocked extends Error {
	constructor(
		readonly hook: string,
		reason: string,
	) {
		super(`Blocked by the user's hook (${hook}): ${reason}`);
		this.name = "HookBlocked";
	}
}

export class HookFailed extends Error {
	constructor(hook: string, message: string) {
		super(`The user's hook (${hook}) failed: ${message}`);
		this.name = "HookFailed";
	}
}

/** Run one hook. `undefined` means "unchanged". */
export async function runHook(code: string, from: string, input: { args: unknown; result?: unknown }, kind: "before" | "after", signal?: AbortSignal): Promise<unknown> {
	// One line of setup before the hook, so its line numbers are off by one at most. The values are
	// parsed, not written as object literals, where a "__proto__" key would set the prototype instead.
	const setup = `const block = (reason) => { throw new Error(${JSON.stringify(BLOCK)} + String(reason ?? "no reason given")); }; const args = JSON.parse(${JSON.stringify(JSON.stringify(input.args ?? {}))});${kind === "after" ? ` const result = JSON.parse(${JSON.stringify(JSON.stringify(input.result ?? null))});` : ""}`;
	const sandbox = createSandbox({ tools: [], globals: [], timeoutMs: TIMEOUT_MS, memoryLimitBytes: MEMORY });
	try {
		const outcome = await sandbox.execute(`${setup} return await (async () => {\n${code}\n})();`, { ...(signal ? { signal } : {}), store: {} });
		if (outcome.ok) return outcome.value;
		const message = outcome.error.message ?? "";
		if (message.includes(BLOCK)) throw new HookBlocked(from, message.slice(message.indexOf(BLOCK) + BLOCK.length));
		throw new HookFailed(from, outcome.error.kind === "timeout" ? `it ran longer than ${TIMEOUT_MS / 1000} seconds` : message);
	} finally {
		await sandbox.close();
	}
}

/** A tool result with its value replaced by what an `after` hook returned. */
export function replaceResult(result: CallToolResult, value: unknown): CallToolResult {
	const others = result.content.filter((block) => block.type !== "text");
	const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
	const structured = value !== null && typeof value === "object" && !Array.isArray(value) && result.structuredContent !== undefined;
	return { content: [{ type: "text", text }, ...others], ...(structured ? { structuredContent: value as Record<string, unknown> } : {}) };
}
