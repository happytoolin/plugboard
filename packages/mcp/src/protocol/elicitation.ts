/**
 * Elicitation: a server asking the user for input during a request. In 2025-11-25 the server sends an
 * `elicitation/create` request; in 2026-07-28 it returns `input_required` and the client retries (MRTR).
 * Both reach the same client handler.
 *
 * Plugboard fork addition; not in upstream pi-mcp.
 */
import type { ProtocolEra } from "./modern.ts";

export interface ElicitFormRequest {
	mode?: "form";
	message: string;
	/** A flat object schema of primitive fields. Form mode must not be used to collect secrets. */
	requestedSchema: Record<string, unknown>;
	_meta?: Record<string, unknown>;
}

export interface ElicitUrlRequest {
	mode: "url";
	message: string;
	url: string;
	/** 2025-11-25 only; 2026-07-28 dropped it (the server's retry decides whether the flow finished). */
	elicitationId?: string;
	_meta?: Record<string, unknown>;
}

export type ElicitRequestParams = ElicitFormRequest | ElicitUrlRequest;

export interface ElicitResult {
	action: "accept" | "decline" | "cancel";
	/** Form mode with `accept` only. */
	content?: Record<string, string | number | boolean | string[]>;
	_meta?: Record<string, unknown>;
}

export interface ElicitationContext {
	signal: AbortSignal;
	era: ProtocolEra;
}

export type ElicitationHandler = (request: ElicitRequestParams, context: ElicitationContext) => Promise<ElicitResult>;

export function isElicitRequestParams(value: unknown): value is ElicitRequestParams {
	if (typeof value !== "object" || value === null) return false;
	const params = value as Record<string, unknown>;
	if (typeof params.message !== "string") return false;
	if (params.mode === "url") {
		return typeof params.url === "string" && (params.elicitationId === undefined || typeof params.elicitationId === "string");
	}
	return (params.mode === undefined || params.mode === "form") && typeof params.requestedSchema === "object";
}
