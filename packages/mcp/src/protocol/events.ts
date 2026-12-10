/**
 * The Events extension (`io.modelcontextprotocol/events`, SEP-3415): a server lists event types with
 * `events/list`, and a client follows one by polling (`events/poll`) or over a long-lived stream
 * (`events/stream`). Webhook delivery is left out. Plugboard fork addition.
 */
import { isObject } from "./jsonrpc.ts";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** The Events extension's error codes (provisional in SEP-3415). */
export const EVENT_ERROR_CODES = {
	notFound: -32023,
	forbidden: -32024,
	resourceExhausted: -32025,
	unsupported: -32026,
	callbackEndpointError: -32027,
} as const;

export type EventDelivery = "poll" | "push" | "webhook";

/** An event type a server offers. */
export interface EventType {
	name: string;
	description?: string;
	/** The modes it can be followed in: any non-empty subset of poll, push, and webhook. */
	delivery: EventDelivery[];
	/** Arguments a subscription takes (filters, transforms, settings). */
	inputSchema?: Record<string, unknown>;
	/** The shape of each event's `data`. */
	payloadSchema?: Record<string, unknown>;
	_meta?: Record<string, unknown>;
}

/** One event. */
export interface EventOccurrence {
	/** The upstream event's id: the same event seen twice on one subscription has the same id. */
	eventId: string;
	name: string;
	/** ISO 8601: when it happened. */
	timestamp: string;
	data: Record<string, unknown>;
	/** Push only: the subscription's position after this event; null when the type has no replay. */
	cursor?: string | null;
	_meta?: Record<string, unknown>;
}

/** What one subscription is: an event type, its arguments, and where to resume. */
export interface EventSubscriptionParams {
	name: string;
	arguments?: Record<string, unknown>;
	/** null (or absent): start from now. */
	cursor?: string | null;
	/** Don't replay events older than this. */
	maxAgeMs?: number;
}

export interface PollEventsParams extends EventSubscriptionParams {
	maxEvents?: number;
}

export interface PollEventsResult {
	events: EventOccurrence[];
	/** Where to poll from next; null when the type has no replay (then always poll with null). */
	cursor: string | null;
	/** Events were skipped: the server started later than the cursor asked. */
	truncated: boolean;
	/** More are waiting: poll again now. */
	hasMore: boolean;
	/** When the server would like the next poll. */
	nextPollMs?: number;
}

const DELIVERIES = new Set<unknown>(["poll", "push", "webhook"]);

export function isEventType(value: unknown): value is EventType {
	if (!isObject(value) || typeof value.name !== "string" || !value.name) return false;
	if (value.description !== undefined && typeof value.description !== "string") return false;
	if (!Array.isArray(value.delivery) || value.delivery.length === 0 || !value.delivery.every((mode) => DELIVERIES.has(mode))) return false;
	return (value.inputSchema === undefined || isObject(value.inputSchema)) && (value.payloadSchema === undefined || isObject(value.payloadSchema));
}

export function isEventOccurrence(value: unknown): value is EventOccurrence {
	return (
		isObject(value) &&
		typeof value.eventId === "string" &&
		typeof value.name === "string" &&
		typeof value.timestamp === "string" &&
		isObject(value.data) &&
		(value.cursor === undefined || value.cursor === null || typeof value.cursor === "string")
	);
}

/** A cursor as the spec reads it: absent is null. */
export function cursorOf(value: unknown): string | null | undefined {
	if (value === undefined || value === null) return null;
	return typeof value === "string" ? value : undefined;
}

export function validatePollResult(value: unknown): PollEventsResult | undefined {
	if (!isObject(value) || !Array.isArray(value.events) || !value.events.every(isEventOccurrence)) return undefined;
	const cursor = cursorOf(value.cursor);
	if (cursor === undefined) return undefined;
	const nextPollMs = typeof value.nextPollMs === "number" && Number.isFinite(value.nextPollMs) && value.nextPollMs >= 0 ? value.nextPollMs : undefined;
	return { events: value.events, cursor, truncated: value.truncated === true, hasMore: value.hasMore === true, ...(nextPollMs === undefined ? {} : { nextPollMs }) };
}
