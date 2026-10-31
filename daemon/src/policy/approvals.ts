import { randomBytes } from "node:crypto";
import type { CatalogTool } from "../catalog/types.ts";
import type { ApprovalOutcome, Approver, Decision } from "./policy.ts";

/**
 * Approvals in the daemon (PLAN.md §9). A call the policy says to ask about waits here until the
 * user answers in the Mac app or with `plug approve`, the call is cancelled, or the timeout passes,
 * which denies it. The first answer wins. Agents never get a way to answer: the prompt goes to the
 * human, and what the agent hears back says only whether it may go ahead.
 */

export type Answer = "once" | "always" | "deny";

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
	createdAt: number;
	expiresAt: number;
}

export interface BrokerOptions {
	timeoutMs: () => number;
	/** "Always allow": write a rule that allows this exact tool. */
	allowAlways: (toolId: string) => Promise<void>;
	/** A new approval. `watched` says whether the app is listening; if not, it can be opened. */
	onRequest?: (approval: PendingApproval, watched: boolean) => void;
}

const MAX_ARGS = 6_000;
const MAX_SCRIPT = 4_000;

interface Entry {
	approval: PendingApproval;
	settle: (outcome: ApprovalOutcome) => void;
}

export class ApprovalBroker {
	private entries = new Map<string, Entry>();
	/** Changes with every new or settled approval. Starts at the clock, so a restarted daemon never repeats a version. */
	private version = Date.now();
	private waiters = new Set<() => void>();
	private watchers = 0;
	private lastWatchedAt = 0;

	constructor(private readonly options: BrokerOptions) {}

	/** An approver for one agent request: its name and script go into the prompt. */
	approver(context: { client: string; script?: string }): Approver {
		return (tool, args, decision, signal) => this.request(tool, args, decision, context, signal);
	}

	request(tool: CatalogTool, args: unknown, decision: Decision, context: { client: string; script?: string }, signal?: AbortSignal): Promise<ApprovalOutcome> {
		if (signal?.aborted) return Promise.resolve({ approved: false, detail: "the call was cancelled before anyone answered", channel: "cancelled" });
		const timeoutMs = this.options.timeoutMs();
		const now = Date.now();
		const approval: PendingApproval = {
			id: randomBytes(4).toString("hex"),
			toolId: tool.id,
			server: tool.server,
			tool: tool.name,
			...(tool.title ? { title: tool.title } : {}),
			client: context.client,
			why: why(tool, decision),
			reason: decision.reason,
			args: cut(pretty(args), MAX_ARGS),
			...(context.script ? { script: cut(context.script, MAX_SCRIPT) } : {}),
			destructive: tool.annotations?.destructiveHint === true,
			permanent: decision.kind !== "manage",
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
		});
	}

	/** Answer a waiting call. False when it is gone: answered elsewhere, timed out, or cancelled. */
	async answer(id: string, answer: Answer, channel: string): Promise<boolean> {
		const entry = this.entries.get(id);
		if (!entry) return false;
		const where = channel === "app" ? "in the Plugboard app" : channel === "cli" ? "with plug approve" : `(${channel})`;
		entry.settle({ approved: answer !== "deny", detail: answer === "deny" ? `declined ${where}` : `approved ${where}`, channel });
		if (answer === "always" && entry.approval.permanent) {
			try {
				await this.options.allowAlways(entry.approval.toolId);
			} catch (error) {
				console.error(`[approvals] could not save "always allow" for ${entry.approval.toolId}: ${error instanceof Error ? error.message : error}`);
			}
		}
		return true;
	}

	list(): PendingApproval[] {
		return [...this.entries.values()].map((entry) => entry.approval).sort((a, b) => a.createdAt - b.createdAt);
	}

	snapshot(): { version: number; pending: PendingApproval[] } {
		return { version: this.version, pending: this.list() };
	}

	/**
	 * Long poll for the app: answers at once when `after` is not the current version, else when
	 * something changes or `timeoutMs` passes.
	 */
	async wait(after: number | undefined, timeoutMs: number, signal?: AbortSignal): Promise<{ version: number; pending: PendingApproval[] }> {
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

	/** Deny everything still waiting, for shutdown. */
	cancelAll(detail: string): void {
		for (const entry of [...this.entries.values()]) entry.settle({ approved: false, detail, channel: "cancelled" });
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
