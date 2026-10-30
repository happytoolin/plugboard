import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { payloadPreview } from "../src/trace/redact.ts";
import { PB } from "../src/trace/semconv.ts";
import { emitEvent, extractContext, flushTelemetry, initTelemetry, injectContext, inSpan, resetTelemetry } from "../src/trace/telemetry.ts";

let dir: string;
let file: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "plug-otel-"));
	file = join(dir, "traces.db");
	initTelemetry({ role: "test", enabled: true, payloads: "preview", retentionDays: 7, file });
});

afterAll(async () => {
	resetTelemetry();
	await rm(dir, { recursive: true, force: true });
});

const read = <T>(sql: string, ...params: (string | number)[]): T[] => {
	flushTelemetry();
	const db = new Database(file, { readonly: true });
	try {
		return db.query(sql).all(...params) as T[];
	} finally {
		db.close();
	}
};

describe("telemetry", () => {
	it("records nested spans with parents, kinds, attributes, and a shared trace id", async () => {
		await inSpan("tools/call execute", { kind: SpanKind.SERVER, attributes: { [PB.client]: "test-agent" } }, async () => {
			await inSpan("tools/call list_issues", { kind: SpanKind.CLIENT, attributes: { [PB.server]: "linear", [PB.toolId]: "linear__list_issues" } }, async (span) => {
				emitEvent("plugboard.upstream.health", { [PB.server]: "linear", [PB.healthTo]: "ok" });
				span.setAttribute(PB.resultBytes, 123);
			});
		});
		const spans = read<{ name: string; kind: number; trace_id: string; span_id: string; parent_span_id: string | null; server: string | null; tool: string | null; client: string | null; end_us: number | null; role: string; seq: number }>(
			"select name, kind, trace_id, span_id, parent_span_id, server, tool, client, end_us, role, seq from spans order by seq",
		);
		expect(spans.map((s) => s.name)).toEqual(["tools/call execute", "tools/call list_issues"]);
		const [outer, inner] = spans as [(typeof spans)[0], (typeof spans)[0]];
		expect(inner.trace_id).toBe(outer.trace_id);
		expect(inner.parent_span_id).toBe(outer.span_id);
		expect(outer.parent_span_id).toBeNull();
		expect([outer.kind, inner.kind]).toEqual([SpanKind.SERVER, SpanKind.CLIENT]);
		expect(inner).toMatchObject({ server: "linear", tool: "linear__list_issues", role: "test" });
		expect(outer.client).toBe("test-agent");
		expect(spans.every((s) => s.end_us !== null)).toBe(true);
		const [log] = read<{ event_name: string; trace_id: string; span_id: string; server: string }>("select event_name, trace_id, span_id, server from logs");
		expect(log).toMatchObject({ event_name: "plugboard.upstream.health", trace_id: inner.trace_id, span_id: inner.span_id, server: "linear" });
	});

	it("shows a span that has not ended yet, and records errors with status and exception", async () => {
		let release!: () => void;
		const pending = inSpan("hanging", {}, () => new Promise<void>((resolve) => (release = resolve)));
		await Bun.sleep(150);
		expect(read<{ end_us: number | null }>("select end_us from spans where name = 'hanging'")).toEqual([{ end_us: null }]);
		release();
		await pending;
		expect(read<{ end_us: number | null }>("select end_us from spans where name = 'hanging'")[0]?.end_us).not.toBeNull();

		await expect(inSpan("failing", {}, async () => { throw new TypeError("boom Bearer abcdefghijklmnop"); })).rejects.toThrow("boom");
		const [failed] = read<{ status_code: number; status_message: string; error_type: string; events: string }>("select status_code, status_message, error_type, events from spans where name = 'failing'");
		expect(failed?.status_code).toBe(SpanStatusCode.ERROR);
		expect(failed?.error_type).toBe("TypeError");
		expect(failed?.status_message).toBe("boom [redacted]");
		expect(JSON.parse(failed?.events ?? "[]")[0].name).toBe("exception");
	});

	it("propagates W3C trace context through headers and MCP _meta", async () => {
		let carrier: Record<string, string> = {};
		let outerTrace = "";
		await inSpan("client side", {}, async (span) => {
			outerTrace = span.spanContext().traceId;
			carrier = injectContext();
		});
		expect(carrier.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
		// The receiving process continues the same trace, from _meta or from a header.
		for (const source of [carrier, new Headers(carrier)]) {
			await inSpan("server side", { parent: extractContext(source) }, async (span) => {
				expect(span.spanContext().traceId).toBe(outerTrace);
			});
		}
	});

	it("masks secrets in payload previews and caps their size", () => {
		const preview = payloadPreview({ query: "issues", apiKey: "sk-live-0123456789abcdef", note: "Bearer abcdefghijklmnop", big: "x".repeat(5000) }, "preview") ?? "";
		expect(preview).not.toContain("sk-live");
		expect(preview).not.toContain("abcdefghijklmnop");
		expect(preview).toContain('"query":"issues"');
		expect(preview.length).toBeLessThan(2200);
		expect(payloadPreview({ a: 1 }, "none")).toBeUndefined();
	});
});
