import { describe, expect, it } from "bun:test";
import { type AgentRun, AgentRuns } from "../src/server/agent-runs.ts";

/**
 * Paused requests: the work of an agent's request, kept while its client goes back and forth with the
 * user. Every execute and call from a client that can ask the user is one, paused or not.
 */

/** Work that goes on until released, and stops when its run is dropped. */
function work(release: (() => void)[]) {
	return (run: AgentRun<string>) =>
		new Promise<string>((resolve, reject) => {
			release.push(() => resolve("done"));
			run.controller.signal.addEventListener("abort", () => reject(run.controller.signal.reason));
		});
}

const outcome = (step: Promise<unknown>) => step.then((value) => value, (error: Error) => `rejected: ${error.message}`);

describe("paused requests", () => {
	it("keeps every request a client is waiting on, however many there are", async () => {
		const runs = new AgentRuns();
		const release: (() => void)[] = [];
		// More requests at once than the table holds, each with its client waiting on it.
		const rounds = Array.from({ length: 70 }, (_, i) => outcome(runs.start(`request-${i}`, work(release)).next(new AbortController().signal)));
		for (const done of release) done();
		expect(await Promise.all(rounds)).toEqual(Array.from({ length: 70 }, () => ({ done: "done" })));
	});

	it("makes room by dropping the oldest request nobody is waiting on", async () => {
		const runs = new AgentRuns();
		const release: (() => void)[] = [];
		const waitedOn = runs.start("waited-on", work(release));
		const round = outcome(waitedOn.next(new AbortController().signal));
		// Left between rounds: its client got questions and has not come back.
		const left = runs.start<string>("left", work(release));
		left.ask({ key: "q", request: { message: "Allow?", requestedSchema: { type: "object", properties: {} } }, answer: () => {} });
		await left.next(new AbortController().signal);
		for (let i = 0; i < 64; i++) void outcome(runs.start(`more-${i}`, work(release)).next(new AbortController().signal));
		expect(left.controller.signal.aborted).toBe(true);
		expect(waitedOn.controller.signal.aborted).toBe(false);
		for (const done of release) done();
		expect(await round).toEqual({ done: "done" });
	});

	it("stops every request's work when Plugboard stops", async () => {
		const runs = new AgentRuns();
		const release: (() => void)[] = [];
		const run = runs.start("a", work(release));
		const round = outcome(run.next(new AbortController().signal));
		runs.stopAll();
		expect(await round).toBe("rejected: Plugboard stopped while this request was paused");
		expect(runs.size).toBe(0);
	});
});
