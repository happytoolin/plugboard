import type { PlugConfig, ServerConfig } from "../config/types.ts";
import { type ConnectionDeps, type Health, UpstreamConnection } from "./connection.ts";

/** Every configured server's connection. `update()` applies a reloaded config without touching unchanged servers. */
export class UpstreamPool {
	private connections = new Map<string, UpstreamConnection>();

	constructor(
		config: PlugConfig,
		private readonly deps: ConnectionDeps,
	) {
		this.update(config);
	}

	get(name: string): UpstreamConnection | undefined {
		return this.connections.get(name);
	}

	names(): string[] {
		return [...this.connections.keys()].sort();
	}

	health(): Record<string, Health> {
		return Object.fromEntries([...this.connections].map(([name, connection]) => [name, connection.health]));
	}

	/** Close connections whose config changed or that were removed; create the new ones lazily. */
	update(config: PlugConfig): void {
		for (const [name, connection] of this.connections) {
			const next = config.servers[name];
			if (!next || !sameConfig(connection.config, next)) {
				void connection.retire();
				this.connections.delete(name);
			}
		}
		for (const [name, server] of Object.entries(config.servers)) {
			if (!this.connections.has(name)) this.connections.set(name, new UpstreamConnection(name, server, this.deps));
		}
	}

	async closeAll(): Promise<void> {
		await Promise.all([...this.connections.values()].map((connection) => connection.retire()));
	}
}

function sameConfig(a: ServerConfig, b: ServerConfig): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}
