/**
 * Payload previews for spans. Traces stay on this Mac (0600 file), but they are for debugging, not
 * a second vault: values under secret-looking keys, and strings that look like credentials, are masked.
 */

export type PayloadMode = "none" | "preview" | "full";

const SECRET_KEY = /(authorization|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|cookie|credential|session[-_]?id)/i;
const SECRET_VALUE =
	/(Bearer\s+[A-Za-z0-9._~+/=-]{8,}|\bsk[-_][A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
const MASK = "[redacted]";
const LIMITS: Record<PayloadMode, number> = { none: 0, preview: 2_048, full: 65_536 };

function scrub(value: unknown, depth = 0): unknown {
	if (depth > 12) return "[…]";
	if (typeof value === "string") return value.replace(SECRET_VALUE, MASK);
	if (Array.isArray(value)) return value.map((item) => scrub(item, depth + 1));
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, SECRET_KEY.test(key) && item !== null && item !== "" ? MASK : scrub(item, depth + 1)]),
		);
	}
	return value;
}

/** Size in bytes of a value's JSON. */
export function jsonBytes(value: unknown): number {
	try {
		return Buffer.byteLength(JSON.stringify(value) ?? "");
	} catch {
		return 0;
	}
}

/** A masked, size-capped JSON preview, or undefined when payloads are off. */
export function payloadPreview(value: unknown, mode: PayloadMode): string | undefined {
	const limit = LIMITS[mode];
	if (limit === 0 || value === undefined) return undefined;
	let text: string;
	try {
		text = JSON.stringify(scrub(value)) ?? "";
	} catch {
		return "[unserializable]";
	}
	return text.length > limit ? `${text.slice(0, limit)}… (+${text.length - limit} chars)` : text;
}

/** Mask credential-looking substrings in free text, such as error messages. */
export function redactText(text: string): string {
	return text.replace(SECRET_VALUE, MASK);
}
