import type { Tool, ToolAnnotations } from "@plugboard/mcp";

/**
 * One upstream tool as Plugboard knows it. `id` is what agents and scripts use
 * (`tools.<id>(args)`, `plug call <id>`); `name` is what the upstream server calls it.
 */
export interface CatalogTool {
	/** Config name of the server, e.g. `linear`. */
	server: string;
	/** Upstream tool name, e.g. `list_teams` or `aws___list_regions`. Sent in `tools/call`. */
	name: string;
	/**
	 * `${server}__${short}`: a valid JavaScript identifier, unique in the catalog, stable across
	 * refreshes. `short` drops a leading copy of the server name (`aws___list_regions` on server `aws`
	 * becomes `aws__list_regions`).
	 */
	id: string;
	title?: string;
	description?: string;
	inputSchema: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	annotations?: ToolAnnotations;
	/** sha256 of description, schemas, and annotations: detects upstream changes ("rug pulls"). */
	hash: string;
	/** A tool behind an unwrapped gateway: called as the gateway's `tool` with the inner `id` (see upstream/hub.ts). */
	via?: { tool: string; id: string };
}

export interface CatalogSearchHit extends CatalogTool {
	/** Higher is better. Only comparable within one search. */
	score: number;
}

export interface ServerCatalogInfo {
	server: string;
	toolCount: number;
	/** Epoch ms of the last successful `tools/list`. */
	fetchedAt: number;
	/** From the server's cache hint (2026-07-28), if it sent one. */
	ttlMs?: number;
	/** What the server says about itself (MCP instructions). */
	instructions?: string;
}

export interface CatalogDiff {
	added: string[];
	removed: string[];
	/** Tools whose hash changed: description, schema, or annotations differ. */
	changed: string[];
}

export type UpstreamTool = Tool;
