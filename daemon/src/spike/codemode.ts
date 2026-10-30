import type { CodemodeTool } from "@earendil-works/pi-codemode";
import { createSandbox } from "../codemode/sandbox.ts";

/**
 * M0 spike: run a script that calls two injected tools, in parallel and in a
 * chain, and report timings. Proves the wasm and worker load in the binary.
 */
export async function codemodeSpike(): Promise<number> {
	const tools: CodemodeTool[] = [
		{
			name: "alpha__list_items",
			description: "List items.",
			inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
			outputSchema: { type: "array", items: { type: "object" } },
			execute: async (args) => {
				const { limit = 3 } = args as { limit?: number };
				return Array.from({ length: limit }, (_, i) => ({ id: `item-${i}`, score: i * 10 }));
			},
		},
		{
			name: "beta__get_detail",
			description: "Get one item's detail.",
			inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
			execute: async (args) => `detail of ${(args as { id: string }).id}`,
		},
	];

	const started = performance.now();
	const sandbox = createSandbox({ tools, timeoutMs: 10_000, memoryLimitBytes: 64 * 1024 * 1024 });
	try {
		const result = await sandbox.execute(`
			const items = await tools.alpha__list_items({ limit: 4 });
			const details = await Promise.all(items.map((item) => tools.beta__get_detail({ id: item.id })));
			text("got " + details.length + " details");
			return { top: items.filter((item) => item.score >= 20).map((item) => item.id), last: details.at(-1) };
		`);
		const ms = Math.round(performance.now() - started);
		console.log(JSON.stringify({ ok: result.ok, ms, result }, null, 2));
		return result.ok ? 0 : 1;
	} finally {
		await sandbox.close();
	}
}
