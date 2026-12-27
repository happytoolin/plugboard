import { randomBytes } from "node:crypto";
import type { ElicitRequestParams, ElicitResult } from "@plugboard/mcp";
import type { CatalogTool } from "../catalog/types.ts";
import type { ApprovalOutcome, Approver, Decision } from "./policy.ts";
import { type ApprovalHistory, GRANT_MS, type Grant, type Grants, LEARN_AFTER, type LearnedRule, sqlNote } from "./smart.ts";

/**
 * Approvals in the daemon (PLAN.md §9). A call the policy says to ask about waits here until the
 * user answers in the Mac app or with `plug approve`, the call is cancelled, or the timeout passes,
 * which denies it. The first answer wins. Agents never get a way to answer: the prompt goes to the
 * human, and what the agent hears back says only whether it may go ahead.
 */

/** "session": allow this agent to run this tool for the next 8 hours. */
export type Answer = "once" | "session" | "always" | "deny";

/** What the app and the CLI show about one waiting call. */
export interface PendingApproval {
	id: string;
	toolId: string;
	server: string;
	tool: string;
	title?: string;
	/** The agent that made the call. */
	client: string;
	/** Why it asks, in words for the user. */
	why: string;
	/** The policy's own reason, for the curious. */
	reason: string;
	/** The arguments, as indented JSON (cut when very long). */
	args: string;
	/** The script that made the call, when it came from execute (cut when very long). */
	script?: string;
	destructive: boolean;
	/** False for Plugboard's own changes (adding a server, loosening a setting): those never get "always allow". */
	permanent: boolean;
	/** Whether approving it a few more times makes Plugboard allow it from then on. */
	learnable: boolean;
	/** How many times in a row the user has approved this tool. */
	streak: number;
	/** The agent whose own window was asked too (MCP elicitation); the first answer anywhere counts. */
	askedIn?: string;
	createdAt: number;
	expiresAt: number;
}

/**
 * A question an upstream server asked the user mid-call (MCP elicitation): fields to fill in (form), or
 * a page to visit (url), such as a sign-in or a payment. It goes to the user, never to the model.
 */
export interface PendingQuestion {
	id: string;
	server: string;
	/** The agent whose call led to it, when known. */
	client?: string;
	/** The tool being called, when known. */
	toolId?: string;
	mode: "form" | "url";
	/** The server's words. */
	message: string;
	/** Form mode: a flat JSON Schema object of the fields (strings, numbers, booleans, enums). */
	schema?: Record<string, unknown>;
	/** URL mode: the page, and its host shown on its own so a lookalike link is easy to spot. */
	url?: string;
	host?: string;
	askedIn?: string;
	createdAt: number;
	expiresAt: number;
}

/** Where a question came from, for the prompt. */
export interface QuestionContext {
	server: string;
	client?: string;
	toolId?: string;
	askedIn?: string;
}

export interface BrokerOptions {
	timeoutMs: () => number;
	/** "Always allow": write a rule that allows this exact tool. */
	allowAlways: (toolId: string) => Promise<void>;
	/** The user's past answers, to learn from. Without it, nothing is learned. */
	history?: ApprovalHistory;
	/** Whether this tool may be learned (see `canLearn`). */
	canLearn?: (tool: CatalogTool, decision: Decision) => boolean;
	/** Plugboard now allows a tool because the user kept approving it. */
	onLearned?: (approval: PendingApproval) => void;
	/** "Allow for 8 hours". Without it, that answer allows the one call. */
	grants?: Grants;
	/** Whether a learned tool is still allowed by its rule; one the user changed since is no news. */
	stillAllowed?: (toolId: string) => boolean;
	/** A new approval. `watched` says whether the app is listening; if not, it can be opened. */
	onRequest?: (approval: PendingApproval, watched: boolean) => void;
	/** A new question from an upstream server. */
	onQuestion?: (question: PendingQuestion, watched: boolean) => void;
}

const MAX_ARGS = 6_000;
const MAX_SCRIPT = 4_000;

interface Entry {
	approval: PendingApproval;
	settle: (outcome: ApprovalOutcome) => void;
}

interface QuestionEntry {
	question: PendingQuestion;
	settle: (result: ElicitResult) => void;
}

/** What the app shows: waiting calls and questions, plus tools Plugboard learned and 8-hour grants, to take back. */
export interface Snapshot {
	version: number;
	pending: PendingApproval[];
	questions: PendingQuestion[];
	learned: LearnedRule[];
	grants: Grant[];
}

/** What an approval or a question is told once it is waiting: its id, for a second channel to answer. */
export type OnPending<T> = (pending: T) => void;

export class ApprovalBroker {
	private entries = new Map<string, Entry>();
	private questions = new Map<string, QuestionEntry>();
	/** Changes with every new or settled approval. Starts at the clock, so a restarted daemon never repeats a version. */
	private version = Date.now();
	private waiters = new Set<() => void>();
	private watchers = 0;
	private lastWatchedAt = 0;
	/** Set by close(): why nothing can be asked any more. */
	private closed: string | undefined;

	constructor(private readonly options: BrokerOptions) {}

	/** An approver for one agent request: its name and script go into the prompt. */
	approver(context: { client: string; script?: string; askedIn?: string }, onPending?: OnPending<PendingApproval>): Approver {
		return (tool, args, decision, signal) => this.request(tool, args, decision, context, signal, onPending);
	}

	request(tool: CatalogTool, args: unknown, decision: Decision, context: { client: string; script?: string; askedIn?: string }, signal?: AbortSignal, onPending?: OnPending<PendingApproval>): Promise<ApprovalOutcome> {
		if (signal?.aborted) return Promise.resolve({ approved: false, detail: "the call was cancelled before anyone answered", channel: "cancelled" });
		if (this.closed !== undefined) return Promise.resolve({ approved: false, detail: this.closed, channel: "cancelled" });
		const permanent = decision.kind !== "manage";
		if (permanent && this.options.grants?.has(context.client, tool.id)) return Promise.resolve({ approved: true, detail: "allowed for 8 hours by the user", channel: "grant" });
		const learnable = permanent && (this.options.canLearn?.(tool, decision) ?? false) && this.options.history !== undefined;
		const streak = permanent ? (this.options.history?.streak(tool.id) ?? 0) : 0;
		const timeoutMs = this.options.timeoutMs();
		const now = Date.now();
		const approval: PendingApproval = {
			id: randomBytes(4).toString("hex"),
			toolId: tool.id,
			server: tool.server,
			tool: tool.name,
			...(tool.title ? { title: tool.title } : {}),
			client: context.client,
			why: [why(tool, decision), tool.annotations?.destructiveHint === true ? undefined : sqlNote(tool, args), hint(streak, learnable)].filter(Boolean).join(" "),
			reason: decision.reason,
			args: cut(pretty(args), MAX_ARGS),
			...(context.script ? { script: cut(context.script, MAX_SCRIPT) } : {}),
			destructive: tool.annotations?.destructiveHint === true,
			permanent,
			learnable,
			streak,
			...(context.askedIn ? { askedIn: context.askedIn } : {}),
			createdAt: now,
			expiresAt: now + timeoutMs,
		};
		return new Promise((resolve) => {
			const settle = (outcome: ApprovalOutcome) => {
				// Only the first answer counts.
				if (!this.entries.delete(approval.id)) return;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.changed();
				resolve(outcome);
			};
			const timer = setTimeout(() => settle({ approved: false, detail: `no answer within ${duration(timeoutMs)}`, channel: "timeout" }), timeoutMs);
			const onAbort = () => settle({ approved: false, detail: "the call was cancelled before anyone answered", channel: "cancelled" });
			signal?.addEventListener("abort", onAbort, { once: true });
			this.entries.set(approval.id, { approval, settle });
			this.changed();
			this.options.onRequest?.(approval, this.watched());
			onPending?.(approval);
		});
	}

	/**
	 * Ask the user an upstream server's question. Resolves with the answer: accept (with the form's
	 * values), decline, or cancel. No answer in time, or the call going away, is a cancel.
	 */
	ask(request: ElicitRequestParams, context: QuestionContext, signal?: AbortSignal, onPending?: OnPending<PendingQuestion>): Promise<ElicitResult> {
		if (signal?.aborted || this.closed !== undefined) return Promise.resolve({ action: "cancel" });
		const timeoutMs = this.options.timeoutMs();
		const now = Date.now();
		const url = request.mode === "url" ? request.url : undefined;
		const question: PendingQuestion = {
			id: randomBytes(4).toString("hex"),
			server: context.server,
			...(context.client ? { client: context.client } : {}),
			...(context.toolId ? { toolId: context.toolId } : {}),
			mode: request.mode === "url" ? "url" : "form",
			message: cut(request.message, MAX_ARGS),
			...(request.mode === "url" ? {} : { schema: request.requestedSchema }),
			...(url ? { url, host: hostOf(url) } : {}),
			...(context.askedIn ? { askedIn: context.askedIn } : {}),
			createdAt: now,
			expiresAt: now + timeoutMs,
		};
		return new Promise((resolve) => {
			const settle = (result: ElicitResult) => {
				if (!this.questions.delete(question.id)) return;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.changed();
				resolve(result);
			};
			const timer = setTimeout(() => settle({ action: "cancel" }), timeoutMs);
			const onAbort = () => settle({ action: "cancel" });
			signal?.addEventListener("abort", onAbort, { once: true });
			this.questions.set(question.id, { question, settle });
			this.changed();
			this.options.onQuestion?.(question, this.watched());
			onPending?.(question);
		});
	}

	/**
	 * Answer a waiting question. Form values are checked against its fields: only the fields it asked
	 * for, each a string, number, boolean, or list of strings. False when it is no longer waiting.
	 */
	answerQuestion(id: string, result: ElicitResult): boolean {
		const entry = this.questions.get(id);
		if (!entry) return false;
		if (result.action !== "accept") {
			entry.settle({ action: result.action === "decline" ? "decline" : "cancel" });
			return true;
		}
		const content = entry.question.mode === "form" ? formContent(entry.question.schema, result.content) : undefined;
		entry.settle({ action: "accept", ...(content ? { content } : {}) });
		return true;
	}

	/**
	 * The agent's window was dismissed without an answer (a client that can't really show questions
	 * may cancel at once): the request keeps waiting, now for the app and the CLI, as if never asked
	 * there. Tells `onRequest` / `onQuestion` again so the app can be brought up.
	 */
	unanswered(id: string): void {
		const entry = this.entries.get(id);
		if (entry?.approval.askedIn) {
			delete entry.approval.askedIn;
			this.changed();
			this.options.onRequest?.(entry.approval, this.watched());
			return;
		}
		const question = this.questions.get(id);
		if (question?.question.askedIn) {
			delete question.question.askedIn;
			this.changed();
			this.options.onQuestion?.(question.question, this.watched());
		}
	}

	/** Whether this approval or question is still waiting. */
	waiting(id: string): boolean {
		return this.entries.has(id) || this.questions.has(id);
	}

	/** Answer a waiting call. False when it is gone: answered elsewhere, timed out, or cancelled. */
	async answer(id: string, answer: Answer, channel: string): Promise<boolean> {
		const entry = this.entries.get(id);
		if (!entry) return false;
		const where = channel === "app" ? "in the Plugboard app" : channel === "cli" ? "with plug approve" : channel === "agent" ? "in the agent's window" : `(${channel})`;
		const { approval } = entry;
		// Plugboard's own changes are approved one at a time: never for 8 hours, never for good.
		const kept = !approval.permanent ? (answer === "deny" ? "deny" : "once") : answer === "session" && !this.options.grants ? "once" : answer;
		entry.settle({ approved: kept !== "deny", detail: kept === "deny" ? `declined ${where}` : kept === "session" ? `allowed for 8 hours ${where}` : `approved ${where}`, channel });
		if (!approval.permanent) return true;
		try {
			this.options.history?.record(approval.toolId, approval.client, kept);
		} catch (error) {
			console.error(`[approvals] could not record the answer for ${approval.toolId}: ${error instanceof Error ? error.message : error}`);
		}
		try {
			if (kept === "session") this.options.grants?.grant(approval.client, approval.toolId, GRANT_MS);
		} catch (error) {
			console.error(`[approvals] could not save the 8-hour grant for ${approval.toolId}: ${error instanceof Error ? error.message : error}`);
		}
		// Approved again and again: from now on it runs, as if the user had chosen "always allow".
		const learned = kept !== "deny" && kept !== "always" && approval.learnable && approval.streak + 1 >= LEARN_AFTER;
		if (kept === "always" || learned) {
			try {
				await this.options.allowAlways(approval.toolId);
				if (learned) {
					this.options.history?.learned({ toolId: approval.toolId, server: approval.server, client: approval.client, at: Date.now() });
					this.options.onLearned?.(approval);
					this.changed();
				}
			} catch (error) {
				console.error(`[approvals] could not save "always allow" for ${approval.toolId}: ${error instanceof Error ? error.message : error}`);
			}
		}
		return true;
	}

	list(): PendingApproval[] {
		return [...this.entries.values()].map((entry) => entry.approval).sort((a, b) => a.createdAt - b.createdAt);
	}

	listQuestions(): PendingQuestion[] {
		return [...this.questions.values()].map((entry) => entry.question).sort((a, b) => a.createdAt - b.createdAt);
	}

	/** Tools Plugboard learned to allow that the user hasn't kept or undone yet. */
	learnedRules(): LearnedRule[] {
		const still = this.options.stillAllowed;
		return (this.options.history?.learnedRules() ?? []).filter((rule) => !still || still(rule.toolId));
	}

	/** "Allow for 8 hours" grants still running. */
	grantList(): Grant[] {
		return this.options.grants?.list() ?? [];
	}

	/** Something the snapshot shows changed outside the broker (a learned tool kept, a grant stopped). */
	touch(): void {
		this.changed();
	}

	snapshot(): Snapshot {
		return { version: this.version, pending: this.list(), questions: this.listQuestions(), learned: this.learnedRules(), grants: this.grantList() };
	}

	/**
	 * Long poll for the app: answers at once when `after` is not the current version, else when
	 * something changes or `timeoutMs` passes.
	 */
	async wait(after: number | undefined, timeoutMs: number, signal?: AbortSignal): Promise<Snapshot> {
		this.watchers++;
		try {
			if (after !== this.version) return this.snapshot();
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					this.waiters.delete(done);
					signal?.removeEventListener("abort", done);
					resolve();
				};
				const timer = setTimeout(done, timeoutMs);
				this.waiters.add(done);
				signal?.addEventListener("abort", done, { once: true });
			});
			return this.snapshot();
		} finally {
			this.watchers--;
			this.lastWatchedAt = Date.now();
		}
	}

	/** Whether the app is listening now, or was a moment ago (between two polls). */
	watched(): boolean {
		return this.watchers > 0 || Date.now() - this.lastWatchedAt < 5_000;
	}

	/**
	 * Plugboard is stopping: deny everything still waiting, and everything asked from now on. Work that
	 * is still running (a script between two calls) would otherwise ask again, with no one left to answer.
	 */
	close(detail: string): void {
		this.closed = detail;
		this.cancelAll(detail);
	}

	/** Deny everything still waiting. */
	cancelAll(detail: string): void {
		for (const entry of [...this.entries.values()]) entry.settle({ approved: false, detail, channel: "cancelled" });
		for (const entry of [...this.questions.values()]) entry.settle({ action: "cancel" });
	}

	private changed(): void {
		this.version++;
		for (const waiter of [...this.waiters]) waiter();
	}
}

/** Why a call asks, in the user's terms. */
function why(tool: CatalogTool, decision: Decision): string {
	switch (decision.kind) {
		case "read-only":
			return `${tool.server} is read-only in Plugboard, and this tool isn’t marked as read-only.`;
		case "destructive":
			return `${tool.server} marks this tool as able to change or delete data.`;
		case "rule":
			return `Your rule ${decision.reason.replace(/^rule /, "")} asks before this tool runs.`;
		case "default":
			return "Your default setting asks before every tool call.";
		case "manage":
			return decision.reason;
		default:
			return decision.reason;
	}
}

/** What more approvals will do, said once the user has approved this tool before. */
function hint(streak: number, learnable: boolean): string | undefined {
	if (streak === 0) return undefined;
	const before = streak === 1 ? "You’ve allowed this before." : `You’ve allowed this ${streak} times in a row.`;
	if (!learnable) return `${before} “Always allow” stops these questions.`;
	const left = Math.max(1, LEARN_AFTER - streak);
	return `${before} Allow it ${left === 1 ? "once more" : `${left} more times`} and Plugboard stops asking, for every agent.`;
}

/** The host of a URL, for showing next to it; the whole URL when it doesn't parse. */
function hostOf(url: string): string {
	try {
		return new URL(url).host || url;
	} catch {
		return url;
	}
}

type FormValue = string | number | boolean | string[];

/** Only the fields a form asked for, each of a primitive type (MCP elicitation forms are flat). */
export function formContent(schema: Record<string, unknown> | undefined, content: unknown): Record<string, FormValue> | undefined {
	if (!content || typeof content !== "object" || Array.isArray(content)) return undefined;
	// A server's schema may be anything: only its own, listed fields count (not "constructor" and the like).
	const listed = schema?.properties;
	const properties = listed && typeof listed === "object" && !Array.isArray(listed) ? (listed as Record<string, unknown>) : {};
	const out: Record<string, FormValue> = {};
	for (const [key, value] of Object.entries(content as Record<string, unknown>)) {
		if (!Object.hasOwn(properties, key)) continue;
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[key] = value;
		else if (Array.isArray(value) && value.every((item) => typeof item === "string")) out[key] = value as string[];
	}
	return Object.keys(out).length ? out : undefined;
}

function pretty(value: unknown): string {
	try {
		return JSON.stringify(value ?? {}, null, 2) ?? "{}";
	} catch {
		return String(value);
	}
}

function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}\n… (${(text.length - max).toLocaleString("en")} more characters)` : text;
}

function duration(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds % 60 === 0 && seconds >= 60) return `${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
	return `${seconds} seconds`;
}
