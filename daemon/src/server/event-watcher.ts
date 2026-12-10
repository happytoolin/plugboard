import { type EventOccurrence, type EventStreamHandlers, type EventSubscriptionParams, type McpEventStream, McpError, type PollEventsParams, type PollEventsResult } from "@plugboard/mcp";
import type { EventStore, EventSubscription, InboxEvent } from "../catalog/events.ts";
import type { PlugConfig } from "../config/types.ts";
import { PB } from "../trace/semconv.ts";
import { emitEvent } from "../trace/telemetry.ts";

/**
 * Follows every subscription that is on (MCP Events extension). One loop per subscription:
 *
 * - **Poll** when the event type offers it: `events/poll` at the pace the server asks for (at least
 *   2 seconds apart), at once again while it says more are waiting.
 * - **Push** otherwise: a long-lived `events/stream`, opened again (after a short random wait) when
 *   it ends, breaks, or goes quiet for three heartbeats.
 * - **Webhook** only: not followed. Plugboard runs on a laptop, with no address a server can reach.
 *
 * The cursor is saved as it moves, so a restart resumes where it stopped, replaying at most a day.
 * Each event is kept once per subscription. The server ending a subscription (it no longer exists,
 * access was revoked, the arguments are wrong) stops it, with why; anything else is tried again later.
 */

/** What the watcher needs of a server's connection. */
export interface EventSource {
	pollEvents(params: PollEventsParams, options?: { signal?: AbortSignal }): Promise<PollEventsResult>;
	streamEvents(params: EventSubscriptionParams, handlers: EventStreamHandlers, options?: { signal?: AbortSignal }): Promise<McpEventStream>;
}

export interface WatcherDeps {
	store: EventStore;
	config: () => PlugConfig;
	source: (server: string) => EventSource | undefined;
	/** A new event, kept: for the user's command and the traces. */
	onEvent?: (subscription: EventSubscription, event: InboxEvent) => void;
	/** Test hook: how long to wait (default: really wait). */
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const MIN_POLL_MS = 2_000;
const DEFAULT_POLL_MS = 60_000;
const MAX_POLL_MS = 15 * 60_000;
/** On resume, replay at most this much: a laptop closed for a week shouldn't bring a week back. */
const MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_EVENTS = 100;
const RETRY_MS = [5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000];
/** No such event, not allowed, wrong arguments, not offered: trying again won't help. */
const FINAL_CODES = new Set([-32023, -32024, -32602, -32026, -32601]);

export class EventWatcher {
	private running = new Map<string, AbortController>();
	private stopped = false;

	constructor(private readonly deps: WatcherDeps) {}

	/** Start what should run and stop what shouldn't: after any change to subscriptions or the config. */
	sync(): void {
		if (this.stopped) return;
		const config = this.deps.config();
		const wanted = new Set<string>();
		for (const subscription of this.deps.store.subscriptions()) {
			if (!subscription.enabled || subscription.status === "stopped" || config.servers[subscription.server]?.enabled !== true) continue;
			wanted.add(subscription.id);
			if (!this.running.has(subscription.id)) this.start(subscription.id);
		}
		for (const [id, controller] of this.running) {
			if (!wanted.has(id)) {
				controller.abort();
				this.running.delete(id);
			}
		}
	}

	/** Stop following everything (Plugboard is stopping). */
	stop(): void {
		this.stopped = true;
		for (const controller of this.running.values()) controller.abort();
		this.running.clear();
	}

	/** Whether this subscription's loop runs now. */
	isRunning(id: string): boolean {
		return this.running.has(id);
	}

	/**
	 * Wait (at most `timeoutMs`) until a new subscription has started or failed, so whoever made it
	 * hears whether it works.
	 */
	async settled(id: string, timeoutMs = 15_000): Promise<EventSubscription | undefined> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const subscription = this.deps.store.subscription(id);
			if (!subscription || subscription.status !== "starting" || !this.running.has(id) || Date.now() >= deadline) return subscription;
			await Bun.sleep(50);
		}
	}

	private start(id: string): void {
		const controller = new AbortController();
		this.running.set(id, controller);
		void this.run(id, controller.signal)
			.catch((error) => console.error(`[events] ${id}: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				if (this.running.get(id) === controller) this.running.delete(id);
			});
	}

	private async run(id: string, signal: AbortSignal): Promise<void> {
		let failures = 0;
		while (!signal.aborted) {
			const subscription = this.deps.store.subscription(id);
			if (!subscription?.enabled) return;
			const type = this.deps.store.type(subscription.server, subscription.name);
			if (!type) {
				// Its server may not be loaded yet, or dropped it: look again later.
				this.deps.store.progress(id, { status: "retrying", error: `${subscription.server} doesn't list the event ${subscription.name} (yet)` });
				await this.wait(retryWait(failures++), signal);
				continue;
			}
			const mode = type.delivery.includes("poll") ? "poll" : type.delivery.includes("push") ? "push" : undefined;
			if (!mode) {
				this.deps.store.progress(id, { status: "stopped", error: `${subscription.server} delivers ${subscription.name} only by webhook, which needs an address on the internet; Plugboard follows events by polling or streaming` });
				return;
			}
			const source = this.deps.source(subscription.server);
			if (!source) {
				this.deps.store.progress(id, { status: "retrying", error: `${subscription.server} is not configured` });
				await this.wait(retryWait(failures++), signal);
				continue;
			}
			try {
				const next = mode === "poll" ? await this.pollOnce(subscription, source, signal) : await this.followStream(subscription, source, signal, () => (failures = 0));
				failures = mode === "poll" ? 0 : failures;
				await this.wait(next, signal);
			} catch (error) {
				if (signal.aborted) return;
				const message = describe(error);
				if (error instanceof McpError && (FINAL_CODES.has(error.code) || (error.data as { terminated?: boolean } | undefined)?.terminated === true)) {
					this.deps.store.progress(id, { status: "stopped", error: `${subscription.server} ended it: ${message}` });
					emitEvent("plugboard.events.stopped", { [PB.server]: subscription.server, name: subscription.name, message: message.slice(0, 300) }, "warn");
					return;
				}
				this.deps.store.progress(id, { status: "retrying", error: message });
				await this.wait(retryWait(failures++, mode === "push"), signal);
			}
		}
	}

	/** One poll; returns how long to wait before the next. */
	private async pollOnce(subscription: EventSubscription, source: EventSource, signal: AbortSignal): Promise<number> {
		const result = await source.pollEvents(
			{ name: subscription.name, arguments: subscription.arguments, cursor: subscription.cursor, ...(subscription.cursor === null ? {} : { maxAgeMs: MAX_AGE_MS }), maxEvents: MAX_EVENTS },
			{ signal },
		);
		result.events.forEach((event, index) => this.deliver(subscription, event, result.truncated && index === 0));
		this.deps.store.progress(subscription.id, { cursor: result.cursor, mode: "poll", status: "following", error: null, checked: true });
		if (result.hasMore) return 0;
		return Math.min(Math.max(result.nextPollMs ?? DEFAULT_POLL_MS, MIN_POLL_MS), MAX_POLL_MS);
	}

	/** One stream, until it ends; returns how long to wait before opening it again. Throws when it breaks. */
	private async followStream(subscription: EventSubscription, source: EventSource, signal: AbortSignal, onActive: () => void): Promise<number> {
		let gap = false;
		const save = (change: Parameters<EventStore["progress"]>[1]) => this.deps.store.progress(subscription.id, change);
		const stream = await source.streamEvents(
			{ name: subscription.name, arguments: subscription.arguments, cursor: subscription.cursor, ...(subscription.cursor === null ? {} : { maxAgeMs: MAX_AGE_MS }) },
			{
				onActive: (active) => {
					gap ||= active.truncated;
					onActive();
					save({ cursor: active.cursor, mode: "push", status: "following", error: null, checked: true });
				},
				onEvent: (event) => {
					// The stream's own position goes with each event, so pass the subscription as it is now.
					this.deliver(this.deps.store.subscription(subscription.id) ?? subscription, event, gap);
					gap = false;
					if (event.cursor !== undefined) save({ cursor: event.cursor ?? null });
				},
				onHeartbeat: (cursor) => save({ cursor, checked: true }),
				onError: (error) => emitEvent("plugboard.events.error", { [PB.server]: subscription.server, name: subscription.name, message: error.message.slice(0, 300) }, "warn"),
			},
			{ signal },
		);
		await stream.done;
		// The server closed it on purpose: open it again soon, not all at once with every other client.
		return 1_000 + Math.random() * 4_000;
	}

	private deliver(subscription: EventSubscription, event: EventOccurrence, gap: boolean): void {
		const kept = this.deps.store.receive(subscription, event, gap);
		if (!kept) return;
		emitEvent("plugboard.events.received", { [PB.server]: subscription.server, name: kept.name, subscription: subscription.id });
		try {
			this.deps.onEvent?.(subscription, kept);
		} catch (error) {
			console.error(`[events] ${subscription.id}: ${describe(error)}`);
		}
	}

	private wait(ms: number, signal: AbortSignal): Promise<void> {
		if (ms <= 0 || signal.aborted) return Promise.resolve();
		if (this.deps.sleep) return this.deps.sleep(ms, signal);
		return new Promise((resolve) => {
			const timer = setTimeout(done, ms);
			function done() {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			}
			signal.addEventListener("abort", done, { once: true });
		});
	}
}

/** Longer after each failure in a row; a stream adds a random part, so many don't come back at once. */
function retryWait(failures: number, jitter = false): number {
	const base = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)] ?? 60_000;
	return jitter ? base + Math.random() * Math.min(base, 5_000) : base;
}

function describe(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}
