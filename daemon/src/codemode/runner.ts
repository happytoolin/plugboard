import { randomBytes } from "node:crypto";
import { type CodemodeResult, type CodemodeTool, parseCodemodeSource, renderDeclarations, renderToolSample } from "@earendil-works/pi-codemode";
import type { CallToolResult } from "@plugboard/mcp";
import type { Catalog } from "../catalog/catalog.ts";
import { toolSignature as signature } from "../catalog/signature.ts";
import type { CatalogTool } from "../catalog/types.ts";
import type { PlugConfig } from "../config/types.ts";
import { context, type Span, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { type Approver, decide, PolicyBlockedError, toolOffBy } from "../policy/policy.ts";
import { jsonBytes, payloadPreview } from "../trace/redact.ts";
import {
	ATTR_ERROR_TYPE,
	ATTR_GEN_AI_OPERATION_NAME,
	ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
	ATTR_GEN_AI_TOOL_CALL_RESULT,
	ATTR_GEN_AI_TOOL_NAME,
	ATTR_MCP_METHOD_NAME,
	GEN_AI_OPERATION_EXECUTE_TOOL,
	PB,
} from "../trace/semconv.ts";
import { emitEvent, inSpan, payloadMode } from "../trace/telemetry.ts";
import type { UpstreamPool } from "../upstream/pool.ts";
import { describeForAgents, type ServerStatus, serverStatuses, unavailableTag } from "../upstream/status.ts";
import type { Builtin } from "../manage/builtin.ts";
import type { ExecutionLog } from "./log.ts";
import { createSandbox } from "./sandbox.ts";
import type { ShapeStore } from "./shape.ts";

const MEMORY_LIMIT = 128 * 1024 * 1024;
const MAX_CONCURRENT = 4;
/**
 * The whole script, waiting included. The run-time budget pauses while tool calls are pending, and a
 * script can keep computing during that pause; this cap bounds it.
 */
const WALL_CAP_MS = 5 * 60_000;
const MAX_QUEUED = 32;
const REF_TTL_MS = 10 * 60_000;
const MAX_REFS = 20;
const CHARS_PER_TOKEN = 4;

export interface RunnerDeps {
	catalog: Catalog;
	pool: UpstreamPool;
	config: () => PlugConfig;
	log: ExecutionLog;
	shapes: ShapeStore;
	/** Asks the human about `ask` decisions when a call brings no approver of its own. Without one, `ask` blocks. */
	approver?: Approver;
	/** Plugboard's own tools (server `plugboard`), in the daemon only. */
	builtin?: Builtin;
}

export interface ExecuteOptions {
	/** The calling agent, from MCP client info, or "cli". */
	client: string;
	signal?: AbortSignal;
	/** A `result_ref` from an earlier truncated output, available to the script as `input`. */
	inputRef?: string;
	/** Asks the human for this script's `ask` calls (the daemon's broker, with the client and script). */
	approver?: Approver;
}

export interface ExecuteOutcome {
	ok: boolean;
	text: string;
	images: { data: string; mimeType: string }[];
	executionId: string;
	resultRef?: string;
}

/** The plan's result order (§6): isError throws, then structuredContent, then JSON text, then text. */
export function unwrapResult(result: CallToolResult, tool: string): unknown {
	const text = result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	if (result.isError) throw new Error(text || `${tool} failed`);
	if (result.structuredContent !== undefined) return result.structuredContent;
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			return JSON.parse(trimmed);
		} catch {}
	}
	return text;
}

/** A compute budget that stops counting while tool calls (or approvals, later) are pending. */
class ActiveDeadline {
	private remaining: number;
	private inFlight = 0;
	private armedAt = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	expired = false;

	constructor(
		budgetMs: number,
		private readonly onExpire: () => void,
	) {
		this.remaining = budgetMs;
		this.arm();
	}

	callStarted(): void {
		if (this.inFlight++ === 0) {
			clearTimeout(this.timer);
			this.remaining -= Date.now() - this.armedAt;
		}
	}

	callEnded(): void {
		if (--this.inFlight === 0 && !this.expired) this.arm();
	}

	stop(): void {
		clearTimeout(this.timer);
	}

	private arm(): void {
		this.armedAt = Date.now();
		this.timer = setTimeout(() => {
			this.expired = true;
			this.onExpire();
		}, Math.max(0, this.remaining));
	}
}

export class CancelledWhileQueued extends Error {
	constructor() {
		super("Cancelled before it started");
		this.name = "CancelledWhileQueued";
	}
}

/** At most `size` scripts at once; the rest wait in a bounded queue and leave it when cancelled. */
class Slots {
	private active = 0;
	private waiting: { start: () => void; cancel: () => void }[] = [];

	constructor(
		private readonly size: number,
		private readonly maxWaiting: number,
	) {}

	get activeCount(): number {
		return this.active;
	}

	get waitingCount(): number {
		return this.waiting.length;
	}

	async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (signal?.aborted) throw new CancelledWhileQueued();
		if (this.active >= this.size) {
			if (this.waiting.length >= this.maxWaiting) throw new Error(`Too many scripts queued (${this.maxWaiting}); try again shortly`);
			await new Promise<void>((resolve, reject) => {
				const entry = {
					start: () => {
						signal?.removeEventListener("abort", entry.cancel);
						resolve();
					},
					cancel: () => {
						this.waiting = this.waiting.filter((w) => w !== entry);
						reject(new CancelledWhileQueued());
					},
				};
				this.waiting.push(entry);
				signal?.addEventListener("abort", entry.cancel, { once: true });
			});
		}
		this.active++;
		try {
			// A cancel that landed just as the slot freed: do not start.
			if (signal?.aborted) throw new CancelledWhileQueued();
			return await task();
		} finally {
			this.active--;
			this.waiting.shift()?.start();
		}
	}
}

function firstLine(text: string | undefined, max = 120): string {
	const line = (text ?? "").trim().split("\n")[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}


export class CodeRunner {
	private slots = new Slots(MAX_CONCURRENT, MAX_QUEUED);
	/** Upstream calls in flight, per server and in total: recorded on each call's span for race debugging. */
	private inflight = new Map<string, number>();
	private inflightTotal = 0;
	private refs = new Map<string, { value: unknown; expiresAt: number }>();
	/** `store()`/`load()` values per client, for the life of this process. */
	private stores = new Map<string, Record<string, unknown>>();

	constructor(private readonly deps: RunnerDeps) {}

	/** Tools agents can see: on enabled servers, and not turned off. The sandbox, search, and describe use this. */
	visibleTools(): CatalogTool[] {
		const config = this.deps.config();
		return this.deps.catalog.tools().filter((tool) => this.visible(config, tool));
	}

	/** One tool by id, if agents can see it. */
	visibleTool(id: string): CatalogTool | undefined {
		const tool = this.deps.catalog.get(id);
		return tool && this.visible(this.deps.config(), tool) ? tool : undefined;
	}

	private visible(config: PlugConfig, tool: CatalogTool): boolean {
		if (tool.server === this.deps.builtin?.server) return true;
		return config.servers[tool.server]?.enabled === true && toolOffBy(config, tool) === undefined;
	}

	private toolById(id: string): CatalogTool | undefined {
		return this.visibleTool(id);
	}

	/**
	 * Call one upstream tool, after the policy check. Records the result's shape for tools without an
	 * output schema. Every path that reaches an upstream tool goes through here.
	 */
	async invoke(tool: CatalogTool, args: unknown, signal?: AbortSignal, approver?: Approver): Promise<CallToolResult> {
		const serverInflight = (this.inflight.get(tool.server) ?? 0) + 1;
		this.inflight.set(tool.server, serverInflight);
		this.inflightTotal++;
		const argsPreview = payloadPreview(args, payloadMode());
		try {
			return await inSpan(
				`tools/call ${tool.name}`,
				{
					kind: SpanKind.CLIENT,
					attributes: {
						[ATTR_MCP_METHOD_NAME]: "tools/call",
						[ATTR_GEN_AI_OPERATION_NAME]: GEN_AI_OPERATION_EXECUTE_TOOL,
						[ATTR_GEN_AI_TOOL_NAME]: tool.name,
						[PB.server]: tool.server,
						[PB.toolId]: tool.id,
						[PB.inflightServer]: serverInflight,
						[PB.inflightTotal]: this.inflightTotal,
						[PB.argsBytes]: jsonBytes(args),
						...(argsPreview ? { [ATTR_GEN_AI_TOOL_CALL_ARGUMENTS]: argsPreview } : {}),
					},
				},
				(span) => this.invokeNow(tool, args, signal, span, approver ?? this.deps.approver),
			);
		} finally {
			this.inflight.set(tool.server, (this.inflight.get(tool.server) ?? 1) - 1);
			this.inflightTotal--;
		}
	}

	private async invokeNow(tool: CatalogTool, args: unknown, signal: AbortSignal | undefined, span: Span, approver: Approver | undefined): Promise<CallToolResult> {
		const builtin = tool.server === this.deps.builtin?.server ? this.deps.builtin : undefined;
		// Every path checks visibility first; this is the backstop for a turned-off tool or server.
		const offBy = builtin ? undefined : toolOffBy(this.deps.config(), tool);
		if (!builtin && (offBy !== undefined || this.deps.config().servers[tool.server]?.enabled !== true)) {
			throw new PolicyBlockedError(tool.id, { level: "deny", reason: offBy ? `turned off by the user (${offBy})` : `${tool.server} is turned off` }, "The user turned it off; do not retry.");
		}
		// A malformed request to Plugboard's own tools is refused before anyone is asked.
		const problem = builtin?.check(tool, (args ?? {}) as Record<string, unknown>);
		if (problem) return { content: [{ type: "text", text: problem }], isError: true };
		// Plugboard's own tools decide by the change asked for: tightening runs, loosening asks.
		const decision = builtin ? await builtin.decide(tool, (args ?? {}) as Record<string, unknown>) : decide(this.deps.config(), tool);
		span.setAttributes({ [PB.policyLevel]: decision.level, [PB.policyReason]: decision.reason });
		if (decision.level === "deny") {
			throw new PolicyBlockedError(tool.id, decision, `To allow it: plug policy set ${tool.id} allow`);
		}
		if (decision.level === "ask") {
			const asked = performance.now();
			const outcome = approver ? await approver(tool, args, decision, signal) : { approved: false, detail: "no one can be asked here", channel: "none" };
			span.setAttributes({ [PB.approved]: outcome.approved, [PB.approvalMs]: Math.round(performance.now() - asked), [PB.approvalChannel]: outcome.channel });
			emitEvent("plugboard.approval", { [PB.toolId]: tool.id, [PB.server]: tool.server, [PB.approved]: outcome.approved, [PB.approvalChannel]: outcome.channel, [PB.policyReason]: decision.reason });
			if (!outcome.approved) {
				// Never tell the agent how to approve: that answer belongs to the user.
				throw new PolicyBlockedError(
					tool.id,
					decision,
					approver
						? `It needed the user's approval: ${outcome.detail}. Do not retry unless the user asks you to.`
						: `It needs approval, and no approval channel is set up here. To allow it: plug policy set ${tool.id} allow`,
				);
			}
		}
		if (builtin) return builtin.call(tool, (args ?? {}) as Record<string, unknown>);
		const connection = this.deps.pool.get(tool.server);
		if (!connection) throw new Error(`Server ${tool.server} is not configured`);
		const result = await connection.callTool(tool.name, (args ?? {}) as Record<string, unknown>, signal ? { signal } : {});
		const resultPreview = payloadPreview(result.structuredContent ?? result.content, payloadMode());
		span.setAttributes({ [PB.isError]: result.isError === true, [PB.resultBytes]: jsonBytes(result), ...(resultPreview ? { [ATTR_GEN_AI_TOOL_CALL_RESULT]: resultPreview } : {}) });
		// MCP conventions: a tool result with isError is a failed call, error.type "tool_error".
		if (result.isError) {
			span.setStatus({ code: SpanStatusCode.ERROR, message: "tool returned isError" });
			span.setAttribute(ATTR_ERROR_TYPE, "tool_error");
		}
		if (!result.isError && !tool.outputSchema) {
			try {
				this.deps.shapes.record(tool.id, tool.hash, unwrapResult(result, tool.id));
			} catch {}
		}
		return result;
	}

	/** Every configured server's status: live health from this process's pool, plus what is known without connecting. */
	statuses(): Promise<ServerStatus[]> {
		return serverStatuses(this.deps.config().servers, this.deps.catalog, (name) => this.deps.pool.get(name)?.health);
	}

	/** Where an agent learns it can change Plugboard itself: the overview, and searches that sound like it. */
	private manageNote(): string {
		if (!this.deps.builtin) return "";
		return "\n\nTo change Plugboard itself, call its own tools with call: plugboard__change_tool turns one tool on or off (enable, disable) or sets allow, ask, or deny; plugboard__change_server turns a whole server on or off or makes it read-only; plugboard__list_servers, review_server, search_registry, add_server, remove_server, and sign_in do the rest. Disabling and blocking happen at once; enabling, allowing, and adding ask the user.";
	}

	/**
	 * The `search` tool's text. An empty query lists servers with their status (or one server's tools);
	 * otherwise matching tools, each tagged when the policy blocks it or its server cannot be used now,
	 * plus full declarations of the best three that can run.
	 */
	async search(query: string, options: { server?: string; limit?: number } = {}): Promise<string> {
		const config = this.deps.config();
		const notes = config.servers;
		const statuses = new Map((await this.statuses()).map((s) => [s.name, s]));
		if (options.server && !notes[options.server]) return `No server named "${options.server}". Search with an empty query to list servers.`;
		const tag = (tool: CatalogTool) => {
			if (tool.server === this.deps.builtin?.server) return this.deps.builtin.tag(tool);
			const unavailable = unavailableTag(statuses.get(tool.server));
			if (unavailable) return ` [${unavailable}]`;
			const decision = decide(config, tool);
			if (decision.level === "deny") return ` [blocked: ${decision.reason}]`;
			// Without an approval channel, `ask` cannot be answered, so the call is blocked too.
			if (decision.level === "ask") return this.deps.approver ? " [asks the user first]" : ` [blocked: needs approval, and none is set up; the user can allow it with: plug policy set ${tool.id} allow]`;
			return "";
		};
		if (!query.trim()) {
			if (!options.server) {
				const overview = describeForAgents([...statuses.values()]);
				return overview ? `Servers:\n${overview}\n\nSearch with a query, e.g. search({ query: "list issues" }), or list one server's tools with search({ query: "", server: "linear" }).${this.manageNote()}` : `No servers are configured.${this.manageNote()}`;
			}
			const all = this.deps.catalog.tools(options.server);
			const tools = all.filter((tool) => this.visible(config, tool));
			const limit = options.limit ?? 25;
			const header = describeForAgents([statuses.get(options.server) as ServerStatus]);
			const lines = tools.slice(0, limit).map((tool) => `- ${signature(tool)}${tag(tool)}: ${firstLine(tool.description)}`);
			const more = tools.length > limit ? `\n… and ${tools.length - limit} more; search with a query to narrow them down.` : "";
			return `${header}${lines.length ? `\n\n${lines.join("\n")}${more}` : ""}`;
		}
		// Ask for extra hits: turned-off tools are dropped after ranking.
		const limit = options.limit ?? 8;
		const hits = this.deps.catalog
			.search(query, { ...(options.server ? { server: options.server } : {}), limit: limit + 20 })
			.filter((hit) => this.visible(config, hit))
			.slice(0, limit);
		// A search about changing settings gets pointed at Plugboard's own tools, whatever ranked first.
		const aboutPlugboard = /\b(disabl|enabl|turn(ing)? (on|off)|hide|unhide|config|setting|plugboard|read.?only|writable|approv|permission|polic|(add|remov|install|uninstall|connect)\w* (a |an |the |new )?(mcp )?servers?|(allow|block|deny)\w* (a |the |this )?tools?)/i.test(query);
		const note = aboutPlugboard ? this.manageNote() : "";
		if (hits.length === 0) return `No tools match "${query}". Try other words, or search with an empty query to list servers.${note}`;
		const tags = new Map(hits.map((hit) => [hit.id, tag(hit)]));
		const lines = hits.map((hit) => `- ${signature(hit)}${tags.get(hit.id)}: ${firstLine(hit.description)}`);
		// Declarations only for tools that can run: they are what the model will try next.
		const fails = (hit: CatalogTool) => Boolean(tags.get(hit.id)?.startsWith(" [blocked") || tags.get(hit.id)?.includes(" unavailable: "));
		const top = hits.filter((hit) => !fails(hit)).slice(0, 3).map((hit) => this.sandboxTool(hit));
		const blocked = hits.filter(fails).length;
		const blockedNote = blocked ? "\n\nTools tagged [blocked] or [… unavailable] will fail if called; do not retry them." : "";
		return `${lines.join("\n")}${blockedNote}${top.length ? `\n\nDeclarations of the top ${top.length}:\n\`\`\`ts\n${renderDeclarations({ tools: top })}\n\`\`\`` : ""}${note}`;
	}

	/** The `describe` tool's text: declarations, observed result shapes, and server notes. */
	describe(ids: readonly string[]): string {
		const sections: string[] = [];
		for (const id of ids) {
			const tool = this.toolById(id);
			if (!tool) {
				const guess = this.deps.catalog.search(id.replaceAll("__", " "), { limit: 3 }).map((t) => t.id);
				sections.push(`// Unknown tool ${id}.${guess.length ? ` Did you mean: ${guess.join(", ")}?` : ""}`);
				continue;
			}
			const note = this.deps.config().servers[tool.server]?.note;
			const shape = tool.outputSchema ? undefined : this.deps.shapes.get(tool.id, tool.hash);
			sections.push(
				[
					note ? `// Server ${tool.server}: ${note}` : undefined,
					renderToolSample(this.sandboxTool(tool)),
					shape ? `// Observed result shape (no declared schema): ${shape}` : tool.outputSchema ? undefined : "// No declared result schema yet; the script receives parsed JSON or text.",
				]
					.filter(Boolean)
					.join("\n"),
			);
		}
		return `\`\`\`ts\n${sections.join("\n\n")}\n\`\`\``;
	}

	private sandboxTool(tool: CatalogTool): CodemodeTool {
		return {
			name: tool.id,
			...(tool.description ? { description: tool.description } : {}),
			inputSchema: tool.inputSchema,
			...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
			execute: async () => undefined,
		};
	}

	async execute(source: string, options: ExecuteOptions): Promise<ExecuteOutcome> {
		const queuedAt = performance.now();
		const code = payloadPreview(source, payloadMode());
		const attributes = { [PB.client]: options.client, [PB.queueDepth]: this.slots.waitingCount, [PB.slotsActive]: this.slots.activeCount, ...(code ? { [PB.code]: code } : {}) };
		return inSpan("codemode execute", { attributes }, async (span) => {
			try {
				return await this.slots.run(() => {
					span.setAttribute(PB.queueMs, Math.round(performance.now() - queuedAt));
					return this.executeNow(source, options, span);
				}, options.signal);
			} catch (error) {
				if (!(error instanceof CancelledWhileQueued)) throw error;
				span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
				span.setAttribute(ATTR_ERROR_TYPE, "cancelled");
				return { ok: false, text: "Script cancelled before it started", images: [], executionId: "" };
			}
		});
	}

	private async executeNow(source: string, options: ExecuteOptions, span: Span): Promise<ExecuteOutcome> {
		const executionId = `x_${randomBytes(6).toString("hex")}`;
		span.setAttribute(PB.executionId, executionId);
		// Tool calls arrive from the sandbox worker; parent them on this span explicitly.
		const scriptContext = context.active();
		const startedAt = Date.now();
		const limits = this.deps.config().codemode;
		const calls: { id: string; ok: boolean; ms: number }[] = [];
		const finish = (outcome: Omit<ExecuteOutcome, "executionId">, error?: string): ExecuteOutcome => {
			span.setAttributes({
				[PB.calls]: calls.length,
				[PB.outputChars]: outcome.text.length,
				[PB.truncated]: outcome.resultRef !== undefined,
				...(outcome.resultRef ? { [PB.resultRef]: outcome.resultRef } : {}),
			});
			if (!outcome.ok) {
				span.setStatus({ code: SpanStatusCode.ERROR, message: error ?? "script failed" });
				span.setAttribute(ATTR_ERROR_TYPE, error === "timeout" || error === "cancelled" ? error : "script_error");
			}
			this.deps.log.add({
				traceId: span.spanContext().traceId,
				id: executionId,
				kind: "execute",
				client: options.client,
				code: source,
				ok: outcome.ok,
				...(error ? { error } : {}),
				calls,
				startedAt,
				durationMs: Date.now() - startedAt,
				outputPreview: outcome.text,
			});
			return { ...outcome, executionId };
		};

		let code: string;
		let budgetMs = limits.timeoutMs;
		let maxTokens = limits.maxOutputTokens;
		try {
			const parsed = parseCodemodeSource(source);
			code = parsed.code;
			// A script may tighten the configured limits, never raise them.
			budgetMs = Math.min(parsed.options.timeoutMs ?? budgetMs, budgetMs);
			maxTokens = Math.min(parsed.options.maxOutputTokens ?? maxTokens, maxTokens);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return finish({ ok: false, text: `Invalid script: ${message}`, images: [] }, message);
		}
		if (options.inputRef) {
			const ref = this.refs.get(options.inputRef);
			if (!ref || ref.expiresAt < Date.now()) return finish({ ok: false, text: `Unknown or expired input_ref ${options.inputRef}`, images: [] }, "bad input_ref");
			// Same line, so line numbers in stack traces still match the script.
			code = `const input = ${JSON.stringify(ref.value)}; ${code}`;
		}

		const controller = new AbortController();
		const abort = () => controller.abort();
		options.signal?.addEventListener("abort", abort, { once: true });
		const deadline = new ActiveDeadline(budgetMs, abort);
		const wall = setTimeout(abort, WALL_CAP_MS);
		let callCount = 0;

		const tools: CodemodeTool[] = this.visibleTools().map((tool) => ({
			...this.sandboxTool(tool),
			execute: async (args, { signal }) => {
				if (++callCount > limits.maxCalls) throw new Error(`Call limit reached (${limits.maxCalls} per script)`);
				deadline.callStarted();
				const started = performance.now();
				try {
					const value = unwrapResult(await context.with(scriptContext, () => this.invoke(tool, args, signal, options.approver)), tool.id);
					calls.push({ id: tool.id, ok: true, ms: Math.round(performance.now() - started) });
					return value;
				} catch (error) {
					calls.push({ id: tool.id, ok: false, ms: Math.round(performance.now() - started) });
					throw error;
				} finally {
					deadline.callEnded();
				}
			},
		}));
		const globals: CodemodeTool[] = [
			{
				name: "searchTools",
				description: "Find tools by keywords. Returns [{ id, description, signature }].",
				spread: true,
				signature: "(query: string, options?: { server?: string; limit?: number }): Promise<{ id: string; description: string; signature: string }[]>",
				execute: async (args) => {
					const [query, opts] = args as [string, { server?: string; limit?: number } | undefined];
					return this.deps.catalog
						.search(String(query ?? ""), { ...(opts?.server ? { server: opts.server } : {}), limit: Math.min(opts?.limit ?? 8, 25) })
						.filter((hit) => this.deps.config().servers[hit.server]?.enabled)
						.map((hit) => ({ id: hit.id, description: firstLine(hit.description, 200), signature: signature(hit) }));
				},
			},
			{
				name: "describeTool",
				description: "TypeScript declaration of one tool, with its observed result shape.",
				signature: "(id: string): Promise<string>",
				execute: async (id) => this.describe([String(id)]),
			},
		];

		const client = options.client;
		const store = this.stores.get(client) ?? {};
		const started = performance.now();
		let result: CodemodeResult;
		const sandbox = createSandbox({ tools, globals, timeoutMs: Number.POSITIVE_INFINITY, memoryLimitBytes: MEMORY_LIMIT });
		try {
			result = await sandbox.execute(code, { signal: controller.signal, store });
		} finally {
			deadline.stop();
			clearTimeout(wall);
			options.signal?.removeEventListener("abort", abort);
			await sandbox.close();
		}
		if (result.ok) {
			const next = { ...store, ...result.storeWrites.set };
			for (const key of result.storeWrites.delete) delete next[key];
			this.stores.set(client, next);
		}

		const seconds = ((performance.now() - started) / 1000).toFixed(1);
		const callSummary = calls.length ? ` · ${calls.length} call${calls.length === 1 ? "" : "s"} (${summarizeCalls(calls)})` : "";
		const body: string[] = [];
		const consoleLines: string[] = [];
		const images: { data: string; mimeType: string }[] = [];
		for (const item of result.output) {
			if (item.type === "image") images.push({ data: item.data, mimeType: item.mimeType });
			else if (item.console) consoleLines.push(item.text);
			else body.push(item.text);
		}
		if (consoleLines.length) body.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
		let header: string;
		let error: string | undefined;
		if (result.ok) {
			header = `Script completed in ${seconds}s${callSummary}`;
			if (result.value !== undefined) body.push(typeof result.value === "string" ? result.value : JSON.stringify(result.value, null, 2));
		} else if (deadline.expired) {
			error = "timeout";
			header = `Script timed out after ${Math.round(budgetMs / 1000)}s of run time (tool calls not counted)${callSummary}`;
		} else if (result.error.kind === "aborted" || options.signal?.aborted) {
			error = "cancelled";
			header = `Script cancelled after ${seconds}s${callSummary}`;
		} else {
			error = result.error.message;
			header = `Script failed after ${seconds}s${callSummary}`;
			body.push(result.error.stack ?? `${result.error.name ?? "Error"}: ${result.error.message}`);
		}

		const full = body.join("\n\n");
		const { text, resultRef } = this.budget(full, maxTokens, result.ok ? result.value : undefined);
		return finish({ ok: result.ok, text: text ? `${header}\n\n${text}` : header, images, ...(resultRef ? { resultRef } : {}) }, error);
	}

	/** Keep head and tail within the token budget; keep the full value under a result_ref. */
	private budget(text: string, maxTokens: number, value: unknown): { text: string; resultRef?: string } {
		const maxChars = maxTokens * CHARS_PER_TOKEN;
		if (text.length <= maxChars) return { text };
		const ref = `r_${randomBytes(6).toString("hex")}`;
		this.refs.set(ref, { value: value !== undefined ? value : text, expiresAt: Date.now() + REF_TTL_MS });
		for (const [key, entry] of this.refs) if (entry.expiresAt < Date.now() || this.refs.size > MAX_REFS) this.refs.delete(key);
		const head = Math.floor(maxChars * 0.6);
		const tail = Math.floor(maxChars * 0.3);
		const dropped = Math.round((text.length - head - tail) / CHARS_PER_TOKEN);
		const marker = `\n\n… ${dropped} tokens truncated. The full ${value !== undefined ? "return value" : "output"} is kept for 10 minutes: run another script with input_ref "${ref}" and read it as \`input\` …\n\n`;
		return { text: `${text.slice(0, head)}${marker}${text.slice(-tail)}`, resultRef: ref };
	}
}

function summarizeCalls(calls: { id: string; ok: boolean; ms: number }[]): string {
	const counts = new Map<string, { n: number; failed: number }>();
	for (const call of calls) {
		const entry = counts.get(call.id) ?? { n: 0, failed: 0 };
		entry.n++;
		if (!call.ok) entry.failed++;
		counts.set(call.id, entry);
	}
	return [...counts]
		.map(([id, { n, failed }]) => `${id}${n > 1 ? ` ×${n}` : ""}${failed ? ` (${failed} failed)` : ""}`)
		.join(", ");
}
