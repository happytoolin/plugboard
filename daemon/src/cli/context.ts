import type { Database } from "bun:sqlite";
import { Catalog } from "../catalog/catalog.ts";
import { ExecutionLog } from "../codemode/log.ts";
import { CodeRunner } from "../codemode/runner.ts";
import { ShapeStore } from "../codemode/shape.ts";
import type { Approver } from "../policy/policy.ts";
import { configPath, type LoadedConfig, requireConfig } from "../config/file.ts";
import { SecretResolver } from "../secrets/resolve.ts";
import { openStateDb } from "../state/db.ts";
import type { Health } from "../upstream/connection.ts";
import { captureLoginEnv, type EnvSnapshot, loadEnvSnapshot, saveEnvSnapshot } from "../upstream/env.ts";
import { EraCache } from "../upstream/era-cache.ts";
import { UpstreamPool } from "../upstream/pool.ts";

/**
 * What a command needs, built on first use. Until the daemon exists (M4), CLI commands connect to
 * upstream servers in-process; state.db in WAL mode is safe to share with a running daemon later.
 */
export class Context {
	private loaded: LoadedConfig | undefined;
	private dbValue: Database | undefined;
	private catalogValue: Catalog | undefined;
	private eraCacheValue: EraCache | undefined;
	private poolValue: UpstreamPool | undefined;
	private logValue: ExecutionLog | undefined;
	private runnerValue: CodeRunner | undefined;
	private snapshot: Promise<EnvSnapshot> | undefined;
	readonly resolver = new SecretResolver();
	readonly healthLog: { server: string; health: Health }[] = [];

	constructor(
		readonly json: boolean,
		readonly path = configPath(),
	) {}

	async config(): Promise<LoadedConfig> {
		this.loaded ??= await requireConfig(this.path);
		return this.loaded;
	}

	/** Forget the loaded config after an edit. */
	reloadConfig(loaded?: LoadedConfig): void {
		this.loaded = loaded;
		if (loaded) this.poolValue?.update(loaded.config);
	}

	get db(): Database {
		this.dbValue ??= openStateDb();
		return this.dbValue;
	}

	get catalog(): Catalog {
		this.catalogValue ??= new Catalog(this.db);
		return this.catalogValue;
	}

	get eraCache(): EraCache {
		this.eraCacheValue ??= new EraCache(this.db);
		return this.eraCacheValue;
	}

	get log(): ExecutionLog {
		this.logValue ??= new ExecutionLog(this.db);
		return this.logValue;
	}

	/**
	 * The code-mode runner, over the current config, catalog, and upstream pool. `interactive` lets
	 * `ask` decisions prompt in the terminal (plug call, plug run); `plug mcp` passes false, since its
	 * stdin carries the protocol.
	 */
	async runner(interactive = false): Promise<CodeRunner> {
		if (this.runnerValue) return this.runnerValue;
		const pool = await this.pool();
		this.runnerValue = new CodeRunner({
			catalog: this.catalog,
			pool,
			config: () => (this.loaded as LoadedConfig).config,
			log: this.log,
			shapes: new ShapeStore(this.db),
			...(interactive && process.stdin.isTTY ? { approver: terminalApprover } : {}),
		});
		return this.runnerValue;
	}

	/** The login-shell environment for stdio servers; captured on first need if missing. */
	stdioEnv(): Promise<EnvSnapshot> {
		this.snapshot ??= (async () => {
			const saved = await loadEnvSnapshot();
			if (saved) return saved;
			const fresh = await captureLoginEnv();
			await saveEnvSnapshot(fresh);
			return fresh;
		})();
		return this.snapshot;
	}

	async pool(): Promise<UpstreamPool> {
		if (this.poolValue) return this.poolValue;
		const { config } = await this.config();
		this.poolValue = new UpstreamPool(config, {
			eraCache: this.eraCache,
			resolver: this.resolver,
			stdioEnv: async () => (await this.stdioEnv()).env,
			oauthRedirectUrl: oauthRedirectUrl(config.port),
			onHealth: (server, health) => this.healthLog.push({ server, health }),
			// A one-shot CLI command should try again when asked, not wait out a backoff.
			failureBackoffMs: 0,
		});
		return this.poolValue;
	}

	async close(): Promise<void> {
		await this.poolValue?.closeAll();
		this.dbValue?.close();
	}
}

export function oauthRedirectUrl(port: number): string {
	return `http://127.0.0.1:${port}/oauth/callback`;
}

/** y/N on the terminal for a call the policy says to ask about. */
const terminalApprover: Approver = async (tool, args, decision) => {
	const preview = JSON.stringify(args ?? {});
	process.stderr.write(`\nAllow ${tool.id}? (${decision.reason})\n  args: ${preview.length > 300 ? `${preview.slice(0, 299)}…` : preview}\n[y/N] `);
	process.stdin.resume();
	const answer = await new Promise<string>((resolve) => process.stdin.once("data", (chunk) => resolve(chunk.toString("utf8"))));
	process.stdin.pause();
	return /^y(es)?$/i.test(answer.trim());
};
