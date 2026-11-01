import { createHash } from "node:crypto";

/**
 * Stops an agent from sending the same failing call again and again. After `limit` failures of one
 * tool with the same arguments within `windowMs`, and no success since, identical calls are held for
 * `holdMs` and fail at once with the last error. Different arguments still go through, so an agent
 * that changes its call is never blocked. Plugboard's own tools and recipes are not guarded.
 */

const LIMIT = 3;
const WINDOW_MS = 10 * 60_000;
const HOLD_MS = 2 * 60_000;
const MAX_KEYS = 1_000;

/** JSON with sorted keys, so `{a, b}` and `{b, a}` are the same call. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.keys(value as Record<string, unknown>)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null) ?? "null";
}

/** A short, stable fingerprint of a call's arguments (logged, so insights can find repeats). */
export function argsHash(args: unknown): string {
	return createHash("sha256").update(canonical(args)).digest("hex").slice(0, 10);
}

interface Entry {
	failures: number[];
	message: string;
}

export class RepeatGuard {
	private entries = new Map<string, Entry>();

	constructor(
		private readonly limit = LIMIT,
		private readonly windowMs = WINDOW_MS,
		private readonly holdMs = HOLD_MS,
		private readonly now: () => number = Date.now,
	) {}

	/** Why this call is held, or undefined to let it through. */
	check(toolId: string, args: unknown): string | undefined {
		const entry = this.entries.get(`${toolId}\u0000${argsHash(args)}`);
		if (!entry) return undefined;
		const now = this.now();
		const recent = entry.failures.filter((at) => now - at < this.windowMs);
		const last = recent.at(-1);
		if (recent.length < this.limit || last === undefined || now - last >= this.holdMs) return undefined;
		const minutes = Math.max(1, Math.round((now - (recent[0] as number)) / 60_000));
		const wait = Math.ceil((this.holdMs - (now - last)) / 1000);
		return `Not sent: ${toolId} failed ${recent.length} times in a row with these same arguments in the last ${minutes} minute${minutes === 1 ? "" : "s"}, most recently with: ${entry.message} Plugboard holds identical calls for ${wait} more seconds. Change the arguments, fix the cause, or tell the user; do not retry the same call.`;
	}

	failed(toolId: string, args: unknown, message: string): void {
		const key = `${toolId}\u0000${argsHash(args)}`;
		const now = this.now();
		const entry = this.entries.get(key) ?? { failures: [], message };
		entry.failures = [...entry.failures.filter((at) => now - at < this.windowMs), now].slice(-this.limit * 2);
		entry.message = message.length > 300 ? `${message.slice(0, 299)}…` : message;
		this.entries.delete(key);
		this.entries.set(key, entry);
		// Oldest first in a Map: drop from the front.
		while (this.entries.size > MAX_KEYS) this.entries.delete(this.entries.keys().next().value as string);
	}

	succeeded(toolId: string, args: unknown): void {
		this.entries.delete(`${toolId}\u0000${argsHash(args)}`);
	}
}
