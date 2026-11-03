import type { Prompt } from "@plugboard/mcp";
import type { PlugConfig } from "../config/types.ts";
import { profileHides } from "../policy/policy.ts";
import type { UpstreamPool } from "../upstream/pool.ts";

/**
 * The upstream servers' prompts, offered to agents as Plugboard's own (`<server>__<prompt>`), so a
 * server's slash commands work through Plugboard too. Kept in memory: filled when a server's tools
 * reload, refreshed when it says its prompts changed, and on first ask for a server not seen yet.
 */

/** How long a server's prompt list counts as current without a change notice. */
const FRESH_MS = 30 * 60_000;
/** The first prompts/list waits this long for servers it has never asked; the rest come later. */
const FIRST_WAIT_MS = 2_000;

interface Entry {
	prompts: Prompt[];
	fetchedAt: number;
}

export interface OfferedPrompt {
	/** `<server>__<prompt>`. */
	name: string;
	server: string;
	prompt: Prompt;
}

export class UpstreamPrompts {
	private entries = new Map<string, Entry>();
	private loading = new Map<string, Promise<void>>();

	constructor(
		private readonly pool: () => UpstreamPool | undefined,
		private readonly config: () => PlugConfig,
	) {}

	/** Ask the server for its prompts again. Failures keep the last list. */
	refresh(server: string): Promise<void> {
		const running = this.loading.get(server);
		if (running) return running;
		const connection = this.pool()?.get(server);
		if (!connection || !connection.config.enabled) {
			this.entries.delete(server);
			return Promise.resolve();
		}
		const load = connection
			.listPrompts()
			.then((prompts) => void this.entries.set(server, { prompts, fetchedAt: Date.now() }))
			.catch(() => undefined)
			.finally(() => this.loading.delete(server));
		this.loading.set(server, load);
		return load;
	}

	forget(server: string): void {
		this.entries.delete(server);
	}

	/**
	 * The prompts this connection can use. Servers never asked are asked now (waiting a moment for
	 * them); stale lists are refreshed in the background.
	 */
	async list(profile?: PlugConfig["profiles"][string]): Promise<OfferedPrompt[]> {
		const servers = this.servers(profile);
		const unseen = servers.filter((server) => !this.entries.has(server));
		for (const server of servers) {
			const entry = this.entries.get(server);
			if (entry && Date.now() - entry.fetchedAt > FRESH_MS) void this.refresh(server);
		}
		if (unseen.length) await Promise.race([Promise.all(unseen.map((server) => this.refresh(server))), Bun.sleep(FIRST_WAIT_MS)]);
		// A server listing one name twice: the first one counts (agents can't tell two apart).
		return servers.flatMap((server) => {
			const seen = new Set<string>();
			return (this.entries.get(server)?.prompts ?? []).filter((prompt) => !seen.has(prompt.name) && Boolean(seen.add(prompt.name))).map((prompt) => ({ name: `${server}__${prompt.name}`, server, prompt }));
		});
	}

	/** Fetch one upstream prompt by its Plugboard name; undefined when there is no such prompt here. */
	async get(name: string, args: Record<string, string> | undefined, profile: PlugConfig["profiles"][string] | undefined, signal?: AbortSignal): Promise<import("@plugboard/mcp").GetPromptResult | undefined> {
		// After a restart the lists are empty: load them before saying no.
		let found = this.resolve(name, profile);
		if (!found) {
			await this.list(profile);
			found = this.resolve(name, profile);
		}
		const connection = found ? this.pool()?.get(found.server) : undefined;
		if (!found || !connection) return undefined;
		return connection.getPrompt(found.prompt, args, signal ? { signal } : {});
	}

	/** Which server and prompt a `<server>__<prompt>` name means, if this connection can use it. */
	resolve(name: string, profile?: PlugConfig["profiles"][string]): { server: string; prompt: string } | undefined {
		for (const server of this.servers(profile)) {
			if (!name.startsWith(`${server}__`)) continue;
			const prompt = name.slice(server.length + 2);
			if (this.entries.get(server)?.prompts.some((p) => p.name === prompt)) return { server, prompt };
		}
		return undefined;
	}

	private servers(profile?: PlugConfig["profiles"][string]): string[] {
		return Object.entries(this.config().servers)
			.filter(([name, server]) => server.enabled && !profileHides(profile, { server: name, id: `${name}__prompts` }))
			.map(([name]) => name);
	}
}
