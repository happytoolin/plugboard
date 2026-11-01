import type { CatalogTool, UpstreamTool } from "../catalog/types.ts";

/**
 * MCP servers that are themselves code-mode hubs or gateways, recognized from their tools.
 *
 * - A gateway lists other servers' tools behind `search` and calls them with `invoke` (Executor in
 *   passthrough mode). Plugboard can unwrap one (`unwrap: true`): its catalog gets the tools behind
 *   it, each called through `invoke`, so they look and behave like any other tool here.
 * - A code-mode tool runs scripts in a sandbox of its own (Executor's or Cloudflare's `execute`,
 *   another Plugboard). Agents should send their script to it with `call`, not wrap one script in
 *   another; search and describe say so.
 */

/** Where an unwrapped tool's calls go: the gateway tool to call and the inner tool's id there. */
export const VIA_META = "dev.plugboard/via";

type Schema = { properties?: Record<string, { type?: unknown }>; required?: unknown };

const props = (tool: Pick<UpstreamTool, "inputSchema">) => ((tool.inputSchema as Schema | undefined)?.properties ?? {}) as Record<string, { type?: unknown }>;
const required = (tool: Pick<UpstreamTool, "inputSchema">) => {
	const list = (tool.inputSchema as Schema | undefined)?.required;
	return Array.isArray(list) ? (list as string[]) : [];
};

const CODE_PARAM = /^(code|script|source|program|js|javascript|typescript)$/i;
const CODE_NAME = /(^|_)(execute|exec|run|eval|script|code|run_code|run_script)($|_)/i;

/** A tool that runs a script it is given (Executor's `execute`, Cloudflare's code mode, Plugboard's own). */
export function isCodeModeTool(tool: Pick<UpstreamTool, "name" | "inputSchema">): boolean {
	const codeParam = required(tool).find((name) => CODE_PARAM.test(name));
	return Boolean(codeParam && props(tool)[codeParam]?.type === "string" && CODE_NAME.test(tool.name));
}

export type HubKind = "executor";

/** A gateway whose tools Plugboard knows how to list and call: Executor's passthrough surface. */
export function detectHub(tools: readonly Pick<UpstreamTool, "name" | "inputSchema">[]): HubKind | undefined {
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	const search = byName.get("search");
	const invoke = byName.get("invoke");
	if (byName.has("integrations") && search && invoke && "integration" in props(search) && required(invoke).includes("tool") && "arguments" in props(invoke)) return "executor";
	return undefined;
}

/** For listings: what kind of hub a server is, from its catalog tools. */
export function hubKind(tools: readonly CatalogTool[]): "gateway" | "code-mode" | undefined {
	if (detectHub(tools)) return "gateway";
	return tools.some(isCodeModeTool) ? "code-mode" : undefined;
}

/** What Plugboard needs from a connection to read a gateway. */
export interface HubClient {
	callTool(name: string, args: Record<string, unknown>): Promise<{ content: { type: string; text?: string }[]; isError?: boolean; structuredContent?: unknown }>;
}

function parse(result: Awaited<ReturnType<HubClient["callTool"]>>, what: string): Record<string, unknown> {
	const text = result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
	if (result.isError) throw new Error(`${what} failed: ${text.slice(0, 300)}`);
	if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent as Record<string, unknown>;
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		throw new Error(`${what} did not return JSON`);
	}
}

const MAX_PAGES = 50;

interface Account {
	integration: string;
	integrationDescription?: string;
	owner: string;
	connection: string;
}

/**
 * Every tool behind an Executor gateway, as tools of this server: `<integration>__<tool>`, or
 * `<integration>_<account>__<tool>` when an integration has several accounts. Each carries the
 * Executor id to invoke in `_meta`.
 */
export async function listExecutorTools(client: HubClient, options: { onSkip?: (account: string, error: string) => void } = {}): Promise<UpstreamTool[]> {
	const accounts: Account[] = [];
	for (let offset = 0, page = 0; page < MAX_PAGES; page++) {
		const listed = parse(await client.callTool("integrations", { limit: 50, offset }), "integrations");
		accounts.push(...((listed.items ?? []) as Account[]));
		if (listed.hasMore !== true || typeof listed.nextOffset !== "number") break;
		offset = listed.nextOffset;
	}
	const perIntegration = new Map<string, number>();
	for (const account of accounts) perIntegration.set(account.integration, (perIntegration.get(account.integration) ?? 0) + 1);
	const tools: UpstreamTool[] = [];
	for (const account of accounts) {
		const prefix = (perIntegration.get(account.integration) ?? 0) > 1 ? `${account.integration}_${account.connection}` : account.integration;
		// One account that can't answer (an expired sign-in, a slow server) leaves the others listed.
		const before = tools.length;
		try {
			await listAccount(client, account, prefix, tools);
		} catch (error) {
			tools.length = before;
			options.onSkip?.(`${account.integration} (${account.connection})`, error instanceof Error ? error.message : String(error));
		}
	}
	return tools;
}

async function listAccount(client: HubClient, account: Account, prefix: string, tools: UpstreamTool[]): Promise<void> {
	{
		for (let offset = 0, page = 0; page < MAX_PAGES; page++) {
			// The query is required; with the account filter, every tool of the account matches.
			const found = parse(
				await client.callTool("search", { query: "tool", integration: account.integration, owner: account.owner, connection: account.connection, limit: 20, offset }),
				`search ${account.integration}`,
			);
			for (const item of (found.items ?? []) as { id: string; name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown> }[]) {
				const annotations = item.annotations && typeof item.annotations === "object" ? item.annotations : {};
				tools.push({
					name: `${prefix}__${item.name}`,
					...(item.description ? { description: item.description } : {}),
					inputSchema: (item.inputSchema ?? { type: "object" }) as UpstreamTool["inputSchema"],
					// Executor's own label: tools it would ask about count as able to change data.
					...(annotations.requiresApproval === true ? { annotations: { readOnlyHint: false, destructiveHint: true } } : annotations.readOnlyHint === true ? { annotations: { readOnlyHint: true } } : {}),
					_meta: { [VIA_META]: { tool: "invoke", id: item.id } },
				});
			}
			if (found.hasMore !== true || typeof found.nextOffset !== "number") break;
			offset = found.nextOffset;
		}
	}
}

/** The call to send for an unwrapped tool: the gateway's invoke with the inner tool's id. */
export function viaCall(via: { tool: string; id: string }, args: Record<string, unknown>): { name: string; args: Record<string, unknown> } {
	return { name: via.tool, args: { tool: via.id, arguments: args } };
}
