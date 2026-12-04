import {
	type Attributes,
	type Context,
	context,
	defaultTextMapGetter,
	logs,
	propagation,
	ROOT_CONTEXT,
	type Span,
	type SpanKind,
	SpanStatusCode,
	type TextMapGetter,
	trace,
} from "@opentelemetry/api";
import { SeverityNumber } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, type LogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { BatchSpanProcessor, type SpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import pkg from "../../package.json" with { type: "json" };
import { type PayloadMode, redactText } from "./redact.ts";
import { ATTR_ERROR_TYPE, ATTR_PROCESS_PID, ATTR_SERVICE_INSTANCE_ID, ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION, PB } from "./semconv.ts";
import { SqliteLogRecordProcessor, SqliteSpanProcessor, TraceDb, tracesPath } from "./sqlite.ts";

/**
 * OpenTelemetry for Plugboard: standard spans, span events, and log records, W3C trace context
 * propagation (HTTP `traceparent` headers and MCP `_meta.traceparent`, as the 2026-07-28 spec
 * reserves), recorded locally in traces.db and, when configured, exported over OTLP to any collector
 * (Jaeger, Grafana, Honeycomb). Before `initTelemetry`, or when disabled, the API is a no-op.
 */

export interface TelemetryOptions {
	/** daemon, mcp, or cli. */
	role: string;
	enabled: boolean;
	payloads: PayloadMode;
	retentionDays: number;
	/** OTLP/HTTP base URL, e.g. http://localhost:4318. Also read from OTEL_EXPORTER_OTLP_ENDPOINT. */
	otlpEndpoint?: string;
	/** traces.db path; tests pass a temp file. */
	file?: string;
}

interface State {
	payloads: PayloadMode;
	store?: TraceDb;
	tracerProvider?: TracerProvider;
	loggerProvider?: LoggerProvider;
}

let state: State = { payloads: "preview" };
const SCOPE = "plugboard";

export function initTelemetry(options: TelemetryOptions): void {
	if (state.tracerProvider) return;
	state = { payloads: options.payloads };
	if (!options.enabled || process.env.OTEL_SDK_DISABLED === "true") return;
	const resource = resourceFromAttributes({
		[ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? "plugboard",
		[ATTR_SERVICE_VERSION]: pkg.version,
		[ATTR_SERVICE_INSTANCE_ID]: `${options.role}-${process.pid}`,
		[ATTR_PROCESS_PID]: process.pid,
		[PB.role]: options.role,
	});
	let store: TraceDb;
	try {
		store = new TraceDb(options.file ?? tracesPath(), options.retentionDays);
	} catch (error) {
		// Tracing must never break the work it observes: a traces.db that is locked, full, or damaged
		// costs this process its traces, not the command.
		process.stderr.write(`plugboard: tracing is off for this process, traces.db could not be opened: ${error instanceof Error ? error.message : error}\n`);
		return;
	}
	const spanProcessors: SpanProcessor[] = [new SqliteSpanProcessor(store)];
	const logProcessors: LogRecordProcessor[] = [new SqliteLogRecordProcessor(store)];
	const endpoint = options.otlpEndpoint?.replace(/\/$/, "");
	const fromEnv = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
	if (endpoint || fromEnv) {
		spanProcessors.push(new BatchSpanProcessor({ exporter: new OTLPTraceExporter(endpoint ? { url: `${endpoint}/v1/traces` } : {}) }));
		logProcessors.push(new BatchLogRecordProcessor({ exporter: new OTLPLogExporter(endpoint ? { url: `${endpoint}/v1/logs` } : {}) }));
	}
	const tracerProvider = new TracerProvider({ resource, spanProcessors, spanLimits: { attributeValueLengthLimit: 70_000 } });
	const loggerProvider = new LoggerProvider({ resource, processors: logProcessors });
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
	propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }));
	trace.setGlobalTracerProvider(tracerProvider);
	logs.setGlobalLoggerProvider(loggerProvider);
	state = { payloads: options.payloads, store, tracerProvider, loggerProvider };
	// A synchronous last flush: exit handlers cannot wait for promises.
	process.once("exit", () => store.flush());
}

/** Flush and stop exporters. The local store is flushed synchronously on exit anyway. */
export async function shutdownTelemetry(): Promise<void> {
	const { tracerProvider, loggerProvider, store } = state;
	await Promise.allSettled([tracerProvider?.shutdown(), loggerProvider?.shutdown()]);
	store?.flush();
}

/** Write what is queued to traces.db now (tests, and before reading back). */
export function flushTelemetry(): void {
	state.store?.flush();
}

/** For tests: forget the global providers so another init can run. */
export function resetTelemetry(): void {
	state.store?.close();
	trace.disable();
	logs.disable();
	context.disable();
	propagation.disable();
	state = { payloads: "preview" };
}

export function payloadMode(): PayloadMode {
	return state.payloads;
}

export function tracer() {
	return trace.getTracer(SCOPE, pkg.version);
}

export function recordError(span: Span, error: unknown, type?: string): void {
	const message = redactText(error instanceof Error ? error.message : String(error));
	span.recordException(error instanceof Error ? { name: error.name, message, ...(error.stack ? { stack: redactText(error.stack) } : {}) } : message);
	span.setStatus({ code: SpanStatusCode.ERROR, message });
	span.setAttribute(ATTR_ERROR_TYPE, type ?? (error instanceof Error ? error.name : "error"));
}

export interface SpanStart {
	kind?: SpanKind;
	attributes?: Attributes;
	/** Explicit parent, e.g. extracted from a request; defaults to the active context. */
	parent?: Context;
	/** Start a new trace even when a span is active. */
	root?: boolean;
}

/**
 * Run `fn` in a new active span. A throw records the exception, sets ERROR, and rethrows; the span
 * ends either way. Code may also set the status itself (for results that are errors but not throws).
 */
export async function inSpan<T>(name: string, start: SpanStart, fn: (span: Span) => Promise<T>): Promise<T> {
	const parent = start.root ? ROOT_CONTEXT : (start.parent ?? context.active());
	return tracer().startActiveSpan(name, { ...(start.kind !== undefined ? { kind: start.kind } : {}), ...(start.attributes ? { attributes: start.attributes } : {}), ...(start.root ? { root: true } : {}) }, parent, async (span) => {
		try {
			return await fn(span);
		} catch (error) {
			recordError(span, error);
			throw error;
		} finally {
			span.end();
		}
	});
}

/** The active span, if any. */
export function activeSpan(): Span | undefined {
	return trace.getActiveSpan();
}

type Severity = "debug" | "info" | "warn" | "error";
const SEVERITY: Record<Severity, SeverityNumber> = {
	debug: SeverityNumber.DEBUG,
	info: SeverityNumber.INFO,
	warn: SeverityNumber.WARN,
	error: SeverityNumber.ERROR,
};

/** An OpenTelemetry log record (an "event"), tied to the active span when there is one. */
export function emitEvent(name: string, attributes: Attributes = {}, severity: Severity = "info"): void {
	logs.getLogger(SCOPE, pkg.version).emit({
		eventName: name,
		severityNumber: SEVERITY[severity],
		severityText: severity.toUpperCase(),
		attributes,
		context: context.active(),
	});
}

const headersGetter: TextMapGetter<Headers> = {
	get: (carrier, key) => carrier.get(key) ?? undefined,
	keys: (carrier) => [...carrier.keys()],
};

/** Trace context from HTTP headers or an MCP `_meta` object (`traceparent`, `tracestate`, `baggage`). */
export function extractContext(carrier: Headers | Record<string, unknown> | undefined, base: Context = context.active()): Context {
	if (!carrier) return base;
	if (carrier instanceof Headers) return carrier.has("traceparent") ? propagation.extract(base, carrier, headersGetter) : base;
	if (typeof carrier.traceparent !== "string") return base;
	return propagation.extract(base, carrier as Record<string, string>, defaultTextMapGetter);
}

/** The active trace context as `traceparent` (and `tracestate`, `baggage`) entries. */
export function injectContext(target: Record<string, string> = {}): Record<string, string> {
	propagation.inject(context.active(), target);
	return target;
}
