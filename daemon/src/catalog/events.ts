import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { EventDelivery, EventOccurrence, EventType } from "@plugboard/mcp";
import { migrate } from "../state/db.ts";

/**
 * Events servers offer (MCP Events extension, SEP-3415), the subscriptions Plugboard follows, and
 * the events they brought in.
 *
 * - **Types:** each server's `events/list`, stored at every refresh, like its tools.
 * - **Subscriptions:** an event type and its arguments, made by the user (the app, plug) or by an
 *   agent. Plugboard owns them: their cursor is kept here, so a restart resumes where it stopped.
 * - **Inbox:** the events that came in, for agents (`recentEvents`) and the app, each once per
 *   subscription (by `eventId`). A week and 2,000 events at most.
 */

export interface StoredEventType {
	server: string;
	name: string;
	description?: string;
	delivery: EventDelivery[];
	inputSchema?: Record<string, unknown>;
	payloadSchema?: Record<string, unknown>;
}

export interface EventSubscription {
	id: string;
	server: string;
	name: string;
	arguments: Record<string, unknown>;
	/** Where to resume; null starts from now. */
	cursor: string | null;
	/** Off: kept, but not followed. */
	enabled: boolean;
	/** Show each event as a notification in the app. */
	notify: boolean;
	/** Run the user's `server.event` command for each event. */
	command: boolean;
	/** "user", or the agent that made it. */
	createdBy: string;
	createdAt: number;
	/** How it's followed, once known: poll, push, or why it can't be. */
	mode?: "poll" | "push";
	/** Running, waiting to try again, or stopped by the server (with why). */
	status: "starting" | "following" | "retrying" | "stopped";
	error?: string;
	lastCheckedAt?: number;
	lastEventAt?: number;
}

/** One event that came in. */
export interface InboxEvent {
	/** Grows with every event: pass the last one seen as `after`. */
	seq: number;
	subscription: string;
	server: string;
	name: string;
	eventId: string;
	timestamp: string;
	data: unknown;
	receivedAt: number;
	/** The server skipped events before this one (its cursor fell too far behind). */
	gap: boolean;
}

const KEEP_MS = 7 * 86_400_000;
const KEEP_COUNT = 2_000;
/** An event's data larger than this is kept as a note saying so: agents fetch details with tools. */
const MAX_DATA_BYTES = 64 * 1024;

interface SubscriptionRow {
	id: string;
	server: string;
	name: string;
	arguments: string;
	cursor: string | null;
	enabled: number;
	notify: number;
	command: number;
	created_by: string;
	created_at: number;
	mode: string | null;
	status: string;
	error: string | null;
	last_checked_at: number | null;
	last_event_at: number | null;
}

export class EventStore {
	private listeners = new Set<() => void>();

	constructor(private readonly db: Database) {
		migrate(db, "events", [
			"create table event_types (server text not null, name text not null, description text, delivery text not null, input_schema text, payload_schema text, primary key (server, name))",
			"create table event_subscriptions (id text primary key, server text not null, name text not null, arguments text not null, cursor text, enabled integer not null, notify integer not null, command integer not null, created_by text not null, created_at integer not null, mode text, status text not null, error text, last_checked_at integer, last_event_at integer)",
			"create unique index event_subscriptions_key on event_subscriptions (server, name, arguments)",
			"create table event_inbox (seq integer primary key autoincrement, subscription text not null, server text not null, name text not null, event_id text not null, timestamp text not null, data text not null, received_at integer not null, gap integer not null default 0)",
			"create unique index event_inbox_once on event_inbox (subscription, event_id)",
		]);
	}

	/** Called whenever something the app shows changes: a subscription, its state, or a new event. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	// Types

	/** A server's event types after a refresh; undefined: it offers none. */
	replaceTypes(server: string, types: EventType[] | undefined): void {
		this.db.transaction(() => {
			this.db.run("delete from event_types where server = ?", [server]);
			for (const type of types ?? []) {
				this.db.run("insert or replace into event_types (server, name, description, delivery, input_schema, payload_schema) values (?, ?, ?, ?, ?, ?)", [
					server,
					type.name,
					type.description ?? null,
					JSON.stringify(type.delivery),
					type.inputSchema ? JSON.stringify(type.inputSchema) : null,
					type.payloadSchema ? JSON.stringify(type.payloadSchema) : null,
				]);
			}
		})();
		this.changed();
	}

	types(server?: string): StoredEventType[] {
		type Row = { server: string; name: string; description: string | null; delivery: string; input_schema: string | null; payload_schema: string | null };
		const rows = server === undefined ? this.db.query<Row, []>("select * from event_types order by server, name").all() : this.db.query<Row, [string]>("select * from event_types where server = ? order by name").all(server);
		return rows.map((row) => ({
			server: row.server,
			name: row.name,
			...(row.description ? { description: row.description } : {}),
			delivery: JSON.parse(row.delivery),
			...(row.input_schema ? { inputSchema: JSON.parse(row.input_schema) } : {}),
			...(row.payload_schema ? { payloadSchema: JSON.parse(row.payload_schema) } : {}),
		}));
	}

	type(server: string, name: string): StoredEventType | undefined {
		return this.types(server).find((type) => type.name === name);
	}

	// Subscriptions

	/**
	 * Follow an event type with these arguments. The same type and arguments again give the existing
	 * subscription (turned back on), so asking twice never doubles the events.
	 */
	subscribe(input: { server: string; name: string; arguments?: Record<string, unknown>; notify?: boolean; command?: boolean; createdBy: string }): { subscription: EventSubscription; created: boolean } {
		const args = canonicalJson(input.arguments ?? {});
		const existing = this.db.query<{ id: string }, [string, string, string]>("select id from event_subscriptions where server = ? and name = ? and arguments = ?").get(input.server, input.name, args);
		if (existing) {
			this.update(existing.id, { enabled: true, ...(input.notify !== undefined ? { notify: input.notify } : {}), ...(input.command !== undefined ? { command: input.command } : {}) });
			return { subscription: this.subscription(existing.id) as EventSubscription, created: false };
		}
		const id = randomBytes(4).toString("hex");
		this.db.run(
			"insert into event_subscriptions (id, server, name, arguments, cursor, enabled, notify, command, created_by, created_at, status) values (?, ?, ?, ?, null, 1, ?, ?, ?, ?, 'starting')",
			[id, input.server, input.name, args, input.notify ? 1 : 0, input.command ? 1 : 0, input.createdBy, Date.now()],
		);
		this.changed();
		return { subscription: this.subscription(id) as EventSubscription, created: true };
	}

	subscription(id: string): EventSubscription | undefined {
		const row = this.db.query<SubscriptionRow, [string]>("select * from event_subscriptions where id = ?").get(id);
		return row ? subscriptionOf(row) : undefined;
	}

	subscriptions(server?: string): EventSubscription[] {
		const rows = server === undefined ? this.db.query<SubscriptionRow, []>("select * from event_subscriptions order by created_at").all() : this.db.query<SubscriptionRow, [string]>("select * from event_subscriptions where server = ? order by created_at").all(server);
		return rows.map(subscriptionOf);
	}

	/** What the user (or an agent) changes. Turning one on starts it over: its error goes. */
	update(id: string, change: { enabled?: boolean; notify?: boolean; command?: boolean }): EventSubscription | undefined {
		const current = this.subscription(id);
		if (!current) return undefined;
		this.db.run("update event_subscriptions set enabled = ?, notify = ?, command = ? where id = ?", [Number(change.enabled ?? current.enabled), Number(change.notify ?? current.notify), Number(change.command ?? current.command), id]);
		if (change.enabled === true && !current.enabled) this.db.run("update event_subscriptions set status = 'starting', error = null where id = ?", [id]);
		this.changed();
		return this.subscription(id);
	}

	/** Where it got to, and how it's going: kept by the watcher. */
	progress(id: string, change: { cursor?: string | null; mode?: "poll" | "push"; status?: EventSubscription["status"]; error?: string | null; checked?: boolean }): void {
		const sets: string[] = [];
		const values: (string | number | null)[] = [];
		if (change.cursor !== undefined) sets.push("cursor = ?"), values.push(change.cursor);
		if (change.mode !== undefined) sets.push("mode = ?"), values.push(change.mode);
		if (change.status !== undefined) sets.push("status = ?"), values.push(change.status);
		if (change.error !== undefined) sets.push("error = ?"), values.push(change.error);
		if (change.checked) sets.push("last_checked_at = ?"), values.push(Date.now());
		if (!sets.length) return;
		const before = this.subscription(id);
		this.db.run(`update event_subscriptions set ${sets.join(", ")} where id = ?`, [...values, id]);
		// The app hears about states, not every poll.
		if (before && ((change.status !== undefined && change.status !== before.status) || (change.error !== undefined && (change.error ?? undefined) !== before.error) || (change.mode !== undefined && change.mode !== before.mode))) this.changed();
	}

	remove(id: string): boolean {
		const removed = this.db.run("delete from event_subscriptions where id = ?", [id]).changes > 0;
		if (removed) {
			this.db.run("delete from event_inbox where subscription = ?", [id]);
			this.changed();
		}
		return removed;
	}

	/** Everything about a server's events, when the user removes it. */
	removeServer(server: string): void {
		this.db.run("delete from event_types where server = ?", [server]);
		this.db.run("delete from event_inbox where server = ?", [server]);
		this.db.run("delete from event_subscriptions where server = ?", [server]);
		this.changed();
	}

	/** Servers with event types or subscriptions. */
	servers(): Set<string> {
		const rows = this.db.query<{ server: string }, []>("select server from event_types union select server from event_subscriptions").all();
		return new Set(rows.map((row) => row.server));
	}

	// Inbox

	/** Keep an event. Undefined when this subscription already had it (the same `eventId`). */
	receive(subscription: EventSubscription, event: EventOccurrence, gap = false): InboxEvent | undefined {
		let data = JSON.stringify(event.data ?? {});
		if (data.length > MAX_DATA_BYTES) data = JSON.stringify({ note: `The event's data was ${data.length.toLocaleString("en")} bytes, more than Plugboard keeps. Fetch the details with the server's tools.` });
		const now = Date.now();
		const inserted = this.db.run("insert or ignore into event_inbox (subscription, server, name, event_id, timestamp, data, received_at, gap) values (?, ?, ?, ?, ?, ?, ?, ?)", [
			subscription.id,
			subscription.server,
			event.name || subscription.name,
			event.eventId,
			event.timestamp,
			data,
			now,
			gap ? 1 : 0,
		]);
		if (inserted.changes === 0) return undefined;
		this.db.run("update event_subscriptions set last_event_at = ? where id = ?", [now, subscription.id]);
		this.db.run("delete from event_inbox where received_at < ? or seq <= (select max(seq) from event_inbox) - ?", [now - KEEP_MS, KEEP_COUNT]);
		this.changed();
		return this.inboxEvent(Number(inserted.lastInsertRowid));
	}

	/** Events newest first, or (with `after`) the ones after that `seq`, oldest first. */
	recent(filter: { server?: string; name?: string; subscription?: string; after?: number; since?: number; limit?: number } = {}): InboxEvent[] {
		const where: string[] = [];
		const values: (string | number)[] = [];
		if (filter.server) where.push("server = ?"), values.push(filter.server);
		if (filter.name) where.push("name = ?"), values.push(filter.name);
		if (filter.subscription) where.push("subscription = ?"), values.push(filter.subscription);
		if (filter.after !== undefined) where.push("seq > ?"), values.push(filter.after);
		if (filter.since !== undefined) where.push("received_at >= ?"), values.push(filter.since);
		const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
		const order = filter.after !== undefined ? "asc" : "desc";
		const rows = this.db.query<InboxRow, (string | number)[]>(`select * from event_inbox ${where.length ? `where ${where.join(" and ")}` : ""} order by seq ${order} limit ${limit}`).all(...values);
		return rows.map(inboxOf);
	}

	/** The newest event's `seq`, 0 when there is none. */
	lastSeq(): number {
		return this.db.query<{ seq: number | null }, []>("select max(seq) as seq from event_inbox").get()?.seq ?? 0;
	}

	private inboxEvent(seq: number): InboxEvent | undefined {
		const row = this.db.query<InboxRow, [number]>("select * from event_inbox where seq = ?").get(seq);
		return row ? inboxOf(row) : undefined;
	}

	private changed(): void {
		for (const listener of [...this.listeners]) listener();
	}
}

interface InboxRow {
	seq: number;
	subscription: string;
	server: string;
	name: string;
	event_id: string;
	timestamp: string;
	data: string;
	received_at: number;
	gap: number;
}

function inboxOf(row: InboxRow): InboxEvent {
	return { seq: row.seq, subscription: row.subscription, server: row.server, name: row.name, eventId: row.event_id, timestamp: row.timestamp, data: JSON.parse(row.data), receivedAt: row.received_at, gap: row.gap === 1 };
}

function subscriptionOf(row: SubscriptionRow): EventSubscription {
	return {
		id: row.id,
		server: row.server,
		name: row.name,
		arguments: JSON.parse(row.arguments),
		cursor: row.cursor,
		enabled: row.enabled === 1,
		notify: row.notify === 1,
		command: row.command === 1,
		createdBy: row.created_by,
		createdAt: row.created_at,
		...(row.mode === "poll" || row.mode === "push" ? { mode: row.mode } : {}),
		status: (["starting", "following", "retrying", "stopped"].includes(row.status) ? row.status : "starting") as EventSubscription["status"],
		...(row.error ? { error: row.error } : {}),
		...(row.last_checked_at ? { lastCheckedAt: row.last_checked_at } : {}),
		...(row.last_event_at ? { lastEventAt: row.last_event_at } : {}),
	};
}

/** JSON with sorted keys: the same arguments in any order are one subscription. */
export function canonicalJson(value: unknown): string {
	const sort = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(sort);
		if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((key) => [key, sort((v as Record<string, unknown>)[key])]));
		return v;
	};
	return JSON.stringify(sort(value));
}
