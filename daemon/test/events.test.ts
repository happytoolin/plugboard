import { describe, expect, it } from "bun:test";
import { type EventStreamHandlers, McpError, type McpEventStream, type PollEventsParams, type PollEventsResult } from "@plugboard/mcp";
import { EventStore } from "../src/catalog/events.ts";
import { validateConfig } from "../src/config/validate.ts";
import { type EventSource, EventWatcher } from "../src/server/event-watcher.ts";
import { openStateDb } from "../src/state/db.ts";

const config = validateConfig({ servers: { gh: { command: "x" }, off: { command: "x", enabled: false } } }).config;
const occurrence = (id: string) => ({ eventId: id, name: "pr.opened", timestamp: "2026-12-01T00:00:00Z", data: { id } });

async function until<T>(read: () => T | undefined, timeoutMs = 2_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await Bun.sleep(5);
	}
}

function setup(source: EventSource, delivery: ("poll" | "push" | "webhook")[] = ["poll"]) {
	const db = openStateDb(":memory:");
	const store = new EventStore(db);
	store.replaceTypes("gh", [{ name: "pr.opened", delivery }]);
	const make = () => new EventWatcher({ store, config: () => config, source: (server) => (server === "gh" ? source : undefined), sleep: () => Bun.sleep(1) });
	return { store, make };
}

describe("event store", () => {
	it("keeps one subscription per type and arguments, and each event once per subscription", () => {
		const store = new EventStore(openStateDb(":memory:"));
		const a = store.subscribe({ server: "gh", name: "pr.opened", arguments: { repo: "x", state: "open" }, createdBy: "user" });
		const b = store.subscribe({ server: "gh", name: "pr.opened", arguments: { state: "open", repo: "x" }, createdBy: "codex" });
		expect([a.created, b.created, b.subscription.id]).toEqual([true, false, a.subscription.id]);
		expect(store.receive(a.subscription, occurrence("1"))?.seq).toBe(1);
		expect(store.receive(a.subscription, occurrence("1"))).toBeUndefined();
		store.receive(a.subscription, occurrence("2"), true);
		expect(store.recent().map((e) => [e.eventId, e.gap])).toEqual([["2", true], ["1", false]]);
		expect(store.recent({ after: 1 }).map((e) => e.eventId)).toEqual(["2"]);
		const big = store.receive(a.subscription, { ...occurrence("3"), data: { blob: "x".repeat(70_000) } });
		expect(JSON.stringify(big?.data)).toContain("more than Plugboard keeps");
		expect(store.remove(a.subscription.id)).toBe(true);
		expect(store.recent()).toEqual([]);
	});
});

describe("event watcher", () => {
	it("polls from now, saves the cursor, and resumes from it after a restart, a day back at most", async () => {
		const asked: PollEventsParams[] = [];
		const source: EventSource = {
			pollEvents: async (params): Promise<PollEventsResult> => {
				asked.push(params);
				const at = Number(params.cursor ?? 0);
				return { events: at === 1 ? [occurrence("e1"), occurrence("e1")] : [], cursor: String(at + 1), truncated: false, hasMore: false, nextPollMs: 1 };
			},
			streamEvents: async () => {
				throw new Error("no streams");
			},
		};
		const { store, make } = setup(source);
		const { subscription } = store.subscribe({ server: "gh", name: "pr.opened", createdBy: "user" });
		const watcher = make();
		watcher.sync();
		await until(() => (store.recent().length ? true : undefined));
		watcher.stop();
		expect(store.recent().map((e) => e.eventId)).toEqual(["e1"]);
		expect(asked[0]).toMatchObject({ cursor: null });
		expect(asked[0]?.maxAgeMs).toBeUndefined();
		const saved = store.subscription(subscription.id);
		expect(saved).toMatchObject({ mode: "poll", status: "following" });

		asked.length = 0;
		const again = make();
		again.sync();
		await until(() => (asked.length ? true : undefined));
		again.stop();
		expect(asked[0]).toMatchObject({ cursor: saved?.cursor, maxAgeMs: 86_400_000 });
	});

	it("stops a subscription the server refuses, and one it can only deliver by webhook", async () => {
		const source: EventSource = {
			pollEvents: async () => {
				throw new McpError(-32024, "Forbidden", { reason: "no access" });
			},
			streamEvents: async () => {
				throw new Error("unused");
			},
		};
		const { store, make } = setup(source);
		const { subscription } = store.subscribe({ server: "gh", name: "pr.opened", createdBy: "user" });
		const watcher = make();
		watcher.sync();
		expect(await watcher.settled(subscription.id)).toMatchObject({ status: "stopped", error: "gh ended it: Forbidden" });
		watcher.stop();

		const hooks = setup(source, ["webhook"]);
		const hooked = hooks.store.subscribe({ server: "gh", name: "pr.opened", createdBy: "user" });
		const other = hooks.make();
		other.sync();
		expect((await other.settled(hooked.subscription.id))?.error).toContain("webhook");
		other.stop();
	});

	it("streams, opens the stream again from its cursor when it breaks, and stops when the server ends it", async () => {
		const opened: (string | null | undefined)[] = [];
		const source: EventSource = {
			pollEvents: async () => {
				throw new Error("unused");
			},
			streamEvents: async (params, handlers: EventStreamHandlers): Promise<McpEventStream> => {
				opened.push(params.cursor);
				const round = opened.length;
				handlers.onActive?.({ cursor: params.cursor ?? "c0", truncated: round === 2 });
				if (round === 1) {
					handlers.onEvent({ ...occurrence("e1"), cursor: "c1" });
					handlers.onHeartbeat?.("c2");
					return { active: Promise.resolve({ cursor: "c0", truncated: false }), done: Promise.reject(new McpError(-32603, "went quiet", { stale: true })), close: () => {} };
				}
				handlers.onEvent({ ...occurrence("e2"), cursor: "c3" });
				return { active: Promise.resolve({ cursor: "c2", truncated: true }), done: Promise.reject(new McpError(-32024, "Forbidden", { terminated: true })), close: () => {} };
			},
		};
		const { store, make } = setup(source, ["push"]);
		const { subscription } = store.subscribe({ server: "gh", name: "pr.opened", createdBy: "user" });
		const watcher = make();
		watcher.sync();
		const stopped = await until(() => {
			const current = store.subscription(subscription.id);
			return current?.status === "stopped" ? current : undefined;
		}, 30_000);
		watcher.stop();
		expect(opened).toEqual([null, "c2"]);
		expect(stopped).toMatchObject({ mode: "push", cursor: "c3" });
		expect(store.recent().map((e) => [e.eventId, e.gap])).toEqual([["e2", true], ["e1", false]]);
	}, 40_000);

	it("doesn't follow subscriptions that are off, or on servers that are off", () => {
		const source: EventSource = { pollEvents: async () => ({ events: [], cursor: null, truncated: false, hasMore: false }), streamEvents: async () => { throw new Error("unused"); } };
		const { store, make } = setup(source);
		const off = store.subscribe({ server: "gh", name: "pr.opened", createdBy: "user" }).subscription;
		store.update(off.id, { enabled: false });
		const elsewhere = store.subscribe({ server: "off", name: "pr.opened", createdBy: "user" }).subscription;
		const watcher = make();
		watcher.sync();
		expect([watcher.isRunning(off.id), watcher.isRunning(elsewhere.id)]).toEqual([false, false]);
		watcher.stop();
	});
});
