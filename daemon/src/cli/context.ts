import type { Database } from "bun:sqlite";
import { Catalog } from "../catalog/catalog.ts";
import { SkillStore } from "../catalog/skills.ts";
import { EventStore } from "../catalog/events.ts";
import type { EventWatcher } from "../server/event-watcher.ts";
import { ExecutionLog } from "../codemode/log.ts";
import { CodeRunner } from "../codemode/runner.ts";
import { ShapeStore } from "../codemode/shape.ts";
import { Improvements, improvementsPath, RECIPES_SERVER } from "../improve/store.ts";
import { UsageStore } from "../improve/usage.ts";
import type { Approver } from "../policy/policy.ts";
import { configPath, type LoadedConfig, requireConfig } from "../config/file.ts";
import { SecretResolver } from "../secrets/resolve.ts";
import { openStateDb } from "../state/db.ts";
import type { Health, ListKind } from "../upstream/connection.ts";
import { captureLoginEnv, type EnvSnapshot, loadEnvSnapshot, saveEnvSnapshot } from "../upstream/env.ts";
import { EraCache } from "../upstream/era-cache.ts";
import { UpstreamPool } from "../upstream/pool.ts";

/**
 * What a command needs, built on first use. Until the daemon exists (M4), CLI commands connect to
 * upstream servers in-process; state.db in WAL mode is safe to share with a running daemon later.
 */
export class Context {
	private loaded: LoadedConfig | undefined;
	private loading: Promise<LoadedConfig> | undefined;
	private dbValue: Database | undefined;
	private catalogValue: Catalog | undefined;
	private skillsValue: SkillStore | undefined;
	private eventsValue: EventStore | undefined;
	/** Follows event subscriptions: in the daemon only. */
	eventWatcher: EventWatcher | undefined;
	private eraCacheValue: EraCache | undefined;
	private poolValue: UpstreamPool | undefined;
	private poolPromise: Promise<UpstreamPool> | undefined;
	private logValue: ExecutionLog | undefined;
	private improvementsValue: Improvements | undefined;
	private usageValue: UsageStore | undefined;
	private runnerPromise: Promise<CodeRunner> | undefined;
	private snapshot: Promise<EnvSnapshot> | undefined;
	readonly resolver = new SecretResolver(process.env, async () => ({ ...(await this.stdioEnv()).env }));
	readonly healthLog: { server: string; health: Health }[] = [];
	/** Told of every health change (the daemon turns them into server.down and server.up events). */
	onHealth: ((server: string, health: Health) => void) | undefined;
	/**
	 * Who answers a server's question that no agent call claims (the daemon's broker). Set before the
	 * pool is made; without it, connections don't offer to answer questions at all.
	 */
	elicit: import("../upstream/connection.ts").ConnectionDeps["elicit"];
	/** Told when a server says one of its lists changed (the daemon reloads that server's tools). */
	onListChanged: ((server: string, list: ListKind) => void) | undefined;

	constructor(
		readonly json: boolean,
		readonly path = configPath(),
		/** The daemon backs off for 60 s after a failure; a one-shot CLI command tries again at once. */
		private readonly failureBackoffMs = 0,
	) {}

	/**
	 * The lazy getters below keep the promise, not the value: commands ask for them concurrently
	 * (doctor and the daemon refresh every server at once), and each caller must get the same object.
	 * A second pool would hold connections that close() never closes.
	 */
	config(): Promise<LoadedConfig> {
		if (this.loaded) return Promise.resolve(this.loaded);
		this.loading ??= requireConfig(this.path).then(
			(loaded) => (this.loaded ??= loaded),
			(error) => {
				this.loading = undefined;
				throw error;
			},
		);
		return this.loading;
	}

	/** The config already loaded by `config()`; for synchronous readers in long-lived processes. */
	currentConfig(): LoadedConfig["config"] {
		if (!this.loaded) throw new Error("Config not loaded yet");
		return this.loaded.config;
	}

	/** Use a newly loaded config (after an edit or a file change); drop catalogs of removed servers. */
	reloadConfig(loaded?: LoadedConfig): void {
		this.loaded = loaded;
		this.loading = undefined;
		if (!loaded) return;
		this.poolValue?.update(loaded.config);
		// "plugboard" holds Plugboard's own tools and "recipes" the approved recipes, not configured servers (both names are reserved).
		for (const { server } of this.catalog.servers()) if (server !== "plugboard" && server !== RECIPES_SERVER && !loaded.config.servers[server]) this.catalog.removeServer(server);
		for (const server of this.skills.servers().keys()) if (!loaded.config.servers[server]) this.skills.remove(server);
		for (const server of this.events.servers()) if (!loaded.config.servers[server]) this.events.removeServer(server);
		this.eventWatcher?.sync();
	}

	get db(): Database {
		this.dbValue ??= openStateDb();
		return this.dbValue;
	}

	get catalog(): Catalog {
		this.catalogValue ??= new Catalog(this.db);
		return this.catalogValue;
	}

	/** Skills servers publish (MCP Skills extension), and the files agents read from them. */
	get skills(): SkillStore {
		this.skillsValue ??= new SkillStore(this.db);
		return this.skillsValue;
	}

	/** Event types servers offer, the subscriptions Plugboard follows, and the events they brought in. */
	get events(): EventStore {
		this.eventsValue ??= new EventStore(this.db);
		return this.eventsValue;
	}

	get eraCache(): EraCache {
		this.eraCacheValue ??= new EraCache(this.db);
		return this.eraCacheValue;
	}

	get log(): ExecutionLog {
		this.logValue ??= new ExecutionLog(this.db);
		return this.logValue;
	}

	/** Notes, recipes, and views: improvements.json next to the config. */
	get improvements(): Improvements {
		this.improvementsValue ??= new Improvements(improvementsPath(this.path));
		return this.improvementsValue;
	}

	get usage(): UsageStore {
		this.usageValue ??= new UsageStore(this.db);
		return this.usageValue;
	}

	/** Which tools exist, for checking proposals. */
	get toolLookup(): import("../improve/store.ts").ToolLookup {
		return { exists: (id) => this.catalog.get(id) !== undefined, hash: (id) => this.catalog.get(id)?.hash };
	}

	/**
	 * The code-mode runner, over the current config, catalog, and upstream pool. `interactive` lets
	 * `ask` decisions prompt in the terminal (plug call, plug run); `plug mcp` passes false, since its
	 * stdin carries the protocol. The daemon passes its approvals broker as `approver`.
	 */
	runner(interactive = false, approver?: Approver, builtin?: import("../manage/builtin.ts").Builtin): Promise<CodeRunner> {
		this.runnerPromise ??= this.pool().then((pool) => new CodeRunner({
			catalog: this.catalog,
			skills: this.skills,
			events: this.events,
			eventWatcher: () => this.eventWatcher,
			pool,
			config: () => this.currentConfig(),
			log: this.log,
			shapes: new ShapeStore(this.db),
			improvements: this.improvements,
			usage: this.usage,
			...(approver ? { approver } : interactive && process.stdin.isTTY ? { approver: terminalApprover } : {}),
			...(builtin ? { builtin } : {}),
		}));
		return this.runnerPromise;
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

	pool(): Promise<UpstreamPool> {
		this.poolPromise ??= this.config().then(({ config }) => (this.poolValue = new UpstreamPool(config, {
			eraCache: this.eraCache,
			resolver: this.resolver,
			stdioEnv: async () => (await this.stdioEnv()).env,
			oauthRedirectUrl: oauthRedirectUrl(config.port),
			onHealth: (server, health) => {
				this.healthLog.push({ server, health });
				this.onHealth?.(server, health);
				if (this.healthLog.length > 200) this.healthLog.splice(0, this.healthLog.length - 200);
			},
			onListChanged: (server, list) => this.onListChanged?.(server, list),
			...(this.elicit ? { elicit: this.elicit } : {}),
			failureBackoffMs: this.failureBackoffMs,
		})));
		return this.poolPromise;
	}

	async close(): Promise<void> {
		await (await this.poolPromise?.catch(() => undefined))?.closeAll();
		this.dbValue?.close();
	}
}

export function oauthRedirectUrl(port: number): string {
	return `http://127.0.0.1:${port}/oauth/callback`;
}

let approvals: Promise<unknown> = Promise.resolve();

/** y/N on the terminal for a call the policy says to ask about, one prompt at a time. */
const terminalApprover: Approver = (tool, args, decision, signal) => {
	const next = approvals.then(() => askOnTerminal(tool, args, decision, signal));
	approvals = next.catch(() => false);
	return next;
};

const askOnTerminal: Approver = async (tool, args, decision, signal) => {
	if (signal?.aborted) return { approved: false, detail: "the call was cancelled before anyone answered", channel: "cancelled" };
	const preview = JSON.stringify(args ?? {});
	process.stderr.write(`\nAllow ${tool.id}? (${decision.reason})\n  args: ${preview.length > 300 ? `${preview.slice(0, 299)}…` : preview}\n[y/N] `);
	process.stdin.resume();
	// No answer is a no: the terminal closed (Ctrl-D), or the call timed out or was cancelled while asking.
	const answer = await new Promise<string | undefined>((resolve) => {
		const done = (text?: string) => {
			process.stdin.off("data", onData).off("end", onEnd).off("close", onEnd);
			signal?.removeEventListener("abort", onEnd);
			resolve(text);
		};
		const onData = (chunk: Buffer) => done(chunk.toString("utf8"));
		const onEnd = () => done();
		process.stdin.once("data", onData).once("end", onEnd).once("close", onEnd);
		signal?.addEventListener("abort", onEnd, { once: true });
	});
	process.stdin.pause();
	if (answer === undefined) return { approved: false, detail: signal?.aborted ? "the call was cancelled before anyone answered" : "the terminal closed before anyone answered", channel: "terminal" };
	const approved = /^y(es)?$/i.test(answer.trim());
	return { approved, detail: approved ? "approved in the terminal" : "declined in the terminal", channel: "terminal" };
};
