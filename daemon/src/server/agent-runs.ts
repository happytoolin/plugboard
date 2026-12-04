import { createHash, randomBytes } from "node:crypto";
import type { ElicitRequestParams, ElicitResult } from "@plugboard/mcp";

/**
 * Agent requests paused for the user's answer in the agent's own window (MCP 2026-07-28 multi
 * round-trip requests). The work (a script, a call) keeps running here while the agent's client asks
 * the user; the client then sends the same request again with the answers and the run's token as
 * `requestState`, and gets either more questions or the result. See PLAN.md §9.
 *
 * The token is the only key: random, unguessable, kept in memory, and bound to the request it
 * belongs to, so a retry with other arguments, or after a restart, never runs anything again.
 */

/** One question for the agent's window, and what to do with its answer. */
export interface Ask {
	key: string;
	request: ElicitRequestParams;
	answer(result: ElicitResult): void;
}

export type Step<R> = { done: R } | { asks: Ask[] };

/** Finished runs wait this long for the client to come back for the result. */
const KEEP_FINISHED_MS = 10 * 60_000;
/** Runs nobody came back to in this long are stopped. */
const KEEP_IDLE_MS = 30 * 60_000;
const MAX_RUNS = 64;

export class AgentRun<R> {
	readonly token = randomBytes(18).toString("base64url");
	/** Aborted when the agent cancels a round, or the run is dropped. */
	readonly controller = new AbortController();
	/** The current round's progress sink, while a round waits. */
	progress: ((progress: number, message: string) => void) | undefined;
	rounds = 0;
	seenAt = Date.now();
	finishedAt: number | undefined;
	private asks = new Map<string, Ask>();
	private outcome: { value: R } | { error: unknown } | undefined;
	private waiters = new Set<() => void>();
	private openRounds = 0;

	constructor(
		/** What the request was: a retry must match it. */
		readonly fingerprint: string,
		work: (run: AgentRun<R>) => Promise<R>,
	) {
		work(this).then(
			(value) => this.finish({ value }),
			(error) => this.finish({ error }),
		);
	}

	/** Put a question in front of the agent's client at the next round. */
	ask(ask: Ask): void {
		this.asks.set(ask.key, ask);
		this.wake();
	}

	/** The question was answered elsewhere (the app, the CLI) or timed out: stop asking it. */
	drop(key: string): void {
		this.asks.delete(key);
	}

	/** Answers from a retried request. Keys this run didn't ask (or already dropped) are ignored. */
	answer(responses: Record<string, unknown> | undefined): void {
		for (const [key, value] of Object.entries(responses ?? {})) {
			const ask = this.asks.get(key);
			if (!ask) continue;
			this.asks.delete(key);
			ask.answer(toElicitResult(value));
		}
	}

	/** A client is waiting on this run right now (a round is open). */
	get waitedOn(): boolean {
		return this.openRounds > 0;
	}

	/** The result once the work is done, else the open questions as soon as there are any. */
	async next(signal: AbortSignal): Promise<Step<R>> {
		this.rounds++;
		this.seenAt = Date.now();
		this.openRounds++;
		try {
			return await this.wait(signal);
		} finally {
			this.openRounds--;
			this.seenAt = Date.now();
		}
	}

	private async wait(signal: AbortSignal): Promise<Step<R>> {
		for (;;) {
			if (this.outcome) {
				if ("error" in this.outcome) throw this.outcome.error;
				return { done: this.outcome.value };
			}
			if (this.asks.size > 0) return { asks: [...this.asks.values()] };
			if (signal.aborted) throw signal.reason ?? new Error("cancelled");
			await new Promise<void>((resolve) => {
				const done = () => {
					this.waiters.delete(done);
					signal.removeEventListener("abort", done);
					resolve();
				};
				this.waiters.add(done);
				signal.addEventListener("abort", done, { once: true });
			});
		}
	}

	get finished(): boolean {
		return this.outcome !== undefined;
	}

	private finish(outcome: { value: R } | { error: unknown }): void {
		this.outcome = outcome;
		this.finishedAt = Date.now();
		this.asks.clear();
		this.wake();
	}

	private wake(): void {
		for (const waiter of [...this.waiters]) waiter();
	}
}

export class AgentRuns {
	private runs = new Map<string, AgentRun<unknown>>();

	start<R>(fingerprint: string, work: (run: AgentRun<R>) => Promise<R>): AgentRun<R> {
		this.sweep();
		if (this.runs.size >= MAX_RUNS) {
			// The oldest run nobody is waiting on makes room; its work stops. With a client waiting on
			// every one, none is dropped: open requests are few, and each ends on its own.
			const oldest = [...this.runs.values()].filter((run) => !run.waitedOn).sort((a, b) => a.seenAt - b.seenAt)[0];
			if (oldest) this.drop(oldest);
		}
		const run = new AgentRun<R>(fingerprint, work);
		this.runs.set(run.token, run as AgentRun<unknown>);
		return run;
	}

	/** The run a retry names, if it is still here and the retry is the same request. */
	resume<R>(token: string, fingerprint: string): AgentRun<R> | undefined {
		this.sweep();
		const run = this.runs.get(token);
		return run && run.fingerprint === fingerprint ? (run as AgentRun<R>) : undefined;
	}

	/** The result went to the client: forget the run. */
	delivered(run: AgentRun<unknown>): void {
		this.runs.delete(run.token);
	}

	get size(): number {
		return this.runs.size;
	}

	/** Plugboard is stopping: every run's work stops, and none is kept. */
	stopAll(): void {
		for (const run of [...this.runs.values()]) this.drop(run, "Plugboard stopped while this request was paused");
	}

	private drop(run: AgentRun<unknown>, why = "Plugboard dropped this paused request: nobody came back for it"): void {
		this.runs.delete(run.token);
		run.controller.abort(new Error(why));
	}

	private sweep(): void {
		const now = Date.now();
		for (const run of [...this.runs.values()]) {
			if (run.waitedOn) continue;
			if (run.finishedAt !== undefined ? now - run.finishedAt > KEEP_FINISHED_MS : now - run.seenAt > KEEP_IDLE_MS) this.drop(run);
		}
	}
}

/** What identifies a request across its rounds: the tool and its arguments. */
export function requestFingerprint(client: string, tool: string, args: unknown): string {
	return createHash("sha256").update(JSON.stringify([client, tool, args ?? {}])).digest("base64url");
}

/** A client's answer, as received (untrusted): anything but a well-formed accept is a decline or cancel. */
function toElicitResult(value: unknown): ElicitResult {
	if (!value || typeof value !== "object") return { action: "cancel" };
	const { action, content } = value as { action?: unknown; content?: unknown };
	if (action === "accept") {
		return content && typeof content === "object" && !Array.isArray(content) ? { action: "accept", content: content as ElicitResult["content"] & object } : { action: "accept" };
	}
	return { action: action === "decline" ? "decline" : "cancel" };
}
