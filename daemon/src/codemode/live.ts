/**
 * Runs in progress (scripts and direct calls), for the app's "running now" strip. In memory only:
 * a run is here from its start until it is logged, and its tool calls in flight are listed as they
 * go. The app long-polls `GET /api/running?wait=1&after=<version>`, as it does approvals.
 */

export interface LiveCall {
	tool: string;
	startedAt: number;
}

export interface LiveRun {
	id: string;
	kind: "execute" | "call";
	client: string;
	startedAt: number;
	/** Calls finished so far, and how many of them failed. */
	done: number;
	failed: number;
	/** Calls in flight now, oldest first. */
	calls: LiveCall[];
}

export class LiveRuns {
	private runs = new Map<string, LiveRun>();
	/** Changes with every start, call, and end. Starts at the clock, so a restarted daemon never repeats one. */
	private version = Date.now();
	private waiters = new Set<() => void>();

	start(id: string, kind: LiveRun["kind"], client: string): void {
		this.runs.set(id, { id, kind, client, startedAt: Date.now(), done: 0, failed: 0, calls: [] });
		this.changed();
	}

	/** A call began; the returned function ends it. */
	call(id: string, tool: string): (ok: boolean) => void {
		const run = this.runs.get(id);
		if (!run) return () => {};
		const call: LiveCall = { tool, startedAt: Date.now() };
		run.calls.push(call);
		this.changed();
		return (ok) => {
			const index = run.calls.indexOf(call);
			if (index >= 0) run.calls.splice(index, 1);
			run.done++;
			if (!ok) run.failed++;
			this.changed();
		};
	}

	end(id: string): void {
		if (this.runs.delete(id)) this.changed();
	}

	snapshot(): { version: number; runs: LiveRun[] } {
		return { version: this.version, runs: [...this.runs.values()].sort((a, b) => a.startedAt - b.startedAt).map((run) => ({ ...run, calls: [...run.calls] })) };
	}

	/** The runs now, or once they change after `after` (or the timeout passes). */
	async wait(after: number | undefined, timeoutMs: number, signal?: AbortSignal): Promise<ReturnType<LiveRuns["snapshot"]>> {
		if (after !== this.version) return this.snapshot();
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.waiters.delete(done);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			this.waiters.add(done);
			signal?.addEventListener("abort", done, { once: true });
		});
		return this.snapshot();
	}

	private changed(): void {
		this.version++;
		for (const waiter of [...this.waiters]) waiter();
	}
}

/** The daemon's runs in progress (each `plug` process has its own, unused list). */
export const liveRuns = new LiveRuns();
