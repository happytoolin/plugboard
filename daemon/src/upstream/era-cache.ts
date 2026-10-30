import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { NegotiationMode, ProtocolEra } from "@plugboard/mcp";
import type { ServerConfig } from "../config/types.ts";
import { migrate } from "../state/db.ts";

/**
 * The protocol era each server speaks. The spec says to cache it per server and re-probe when the
 * cached assumption fails. The key includes a fingerprint of the URL or command, so changing a
 * server's address forgets its era.
 */
export class EraCache {
	constructor(private readonly db: Database) {
		migrate(db, "upstream", [
			`create table upstream_era (
				server text primary key,
				fingerprint text not null,
				era text not null,
				protocol_version text not null,
				checked_at integer not null
			)`,
		]);
	}

	static fingerprint(config: ServerConfig): string {
		const identity = config.kind === "http" ? { url: config.url } : { command: config.command, args: config.args, cwd: config.cwd };
		return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
	}

	/** The negotiation mode to connect with: the cached era, or `auto` when unknown. */
	mode(server: string, config: ServerConfig): NegotiationMode {
		const row = this.db
			.query<{ fingerprint: string; era: ProtocolEra; protocol_version: string }, [string]>(
				"select fingerprint, era, protocol_version from upstream_era where server = ?",
			)
			.get(server);
		if (!row || row.fingerprint !== EraCache.fingerprint(config)) return "auto";
		return row.era === "modern" ? { modern: row.protocol_version } : "legacy";
	}

	get(server: string): { era: ProtocolEra; protocolVersion: string; checkedAt: number } | undefined {
		const row = this.db
			.query<{ era: ProtocolEra; protocol_version: string; checked_at: number }, [string]>(
				"select era, protocol_version, checked_at from upstream_era where server = ?",
			)
			.get(server);
		return row ? { era: row.era, protocolVersion: row.protocol_version, checkedAt: row.checked_at } : undefined;
	}

	remember(server: string, config: ServerConfig, era: ProtocolEra, protocolVersion: string): void {
		this.db.run(
			`insert into upstream_era (server, fingerprint, era, protocol_version, checked_at) values (?, ?, ?, ?, ?)
			 on conflict(server) do update set fingerprint = excluded.fingerprint, era = excluded.era,
			 protocol_version = excluded.protocol_version, checked_at = excluded.checked_at`,
			[server, EraCache.fingerprint(config), era, protocolVersion, Date.now()],
		);
	}

	forget(server: string): void {
		this.db.run("delete from upstream_era where server = ?", [server]);
	}
}
