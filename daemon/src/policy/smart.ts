import type { Database } from "bun:sqlite";
import type { CatalogTool } from "../catalog/types.ts";
import type { PlugConfig } from "../config/types.ts";
import { migrate } from "../state/db.ts";
import { type ApprovalOutcome, type Approver, type Decision, decide } from "./policy.ts";
import { nameVerbs, reviewTool, sqlInputOf } from "./review.ts";
import { sqlOnlyReads } from "./sql.ts";

/**
 * Fewer questions without less safety. The user's own settings (rules, the default) stay as they
 * are: this only replaces Plugboard's guesses, and only ever toward what the user would answer.
 *
 * - **What a call does:** a "run any SQL" tool whose SQL only reads runs without asking.
 * - **What a name says:** on a read-only server, an unlabeled tool named like a read (list_…,
 *   get_…) runs without asking, unless the review flags it (runs any code, touches secrets, or its
 *   label and name disagree).
 * - **What the user keeps answering:** after {@link LEARN_AFTER} approvals in a row, a tool that is
 *   safe to learn gets the same rule "Always allow" writes. Tools labeled destructive, tools that
 *   touch secrets or run anything, writes on read-only servers, and the user's exact rules are
 *   never learned.
 * - **Grants:** "allow for 8 hours" for one agent and tool, kept in state.db.
 * - **Once per script:** a script that calls the same tool many times asks once.
 */

export const LEARN_AFTER = 3;
export const GRANT_MS = 8 * 60 * 60 * 1000;
const STREAK_WINDOW_MS = 30 * 86_400_000;

/** The decision for one call, given its arguments. Only loosens Plugboard's own `ask`s. */
export function smartDecision(tool: CatalogTool, args: unknown, base: Decision): Decision {
	if (base.level !== "ask" || (base.kind !== "read-only" && base.kind !== "destructive")) return base;
	const { flags } = reviewTool(tool);
	const sql = sqlInputOf(tool);
	if (sql) {
		// Only when SQL is all that makes it risky: a tool that also touches secrets keeps asking.
		const others = flags.filter((flag) => !(flag.type === "anything" && flag.text.includes("SQL")));
		const text = args && typeof args === "object" ? (args as Record<string, unknown>)[sql] : undefined;
		if (others.length === 0 && typeof text === "string" && sqlOnlyReads(text).reads) {
			return { level: "allow", reason: "its SQL only reads", kind: "read-sql" };
		}
		return base;
	}
	if (base.kind === "read-only" && tool.annotations?.destructiveHint !== true) {
		const { read, write } = nameVerbs(tool.name);
		// A label that says "changes data" on a read-named tool counts only when the server also calls
		// it safe to repeat: list_workspaces labeled non-read-only but idempotent and non-destructive.
		const a = tool.annotations;
		const mislabeled = flags.length > 0 && flags.every((flag) => flag.type === "label") && a?.readOnlyHint === false && a.destructiveHint === false && a.idempotentHint === true;
		if (read && !write && (flags.length === 0 || mislabeled)) return { level: "allow", reason: `its name says it only reads (“${read}”)`, kind: "read-name" };
	}
	return base;
}

/**
 * What happens to a tool's calls in general, for showing the user (`plug policy check`, the app):
 * the decision without arguments, with a note when SQL that only reads runs anyway.
 */
export function standingDecision(config: PlugConfig, tool: CatalogTool): Decision {
	const decision = smartDecision(tool, undefined, decide(config, tool));
	const sql = decision.level === "ask" ? sqlInputOf(tool) : undefined;
	if (sql && smartDecision(tool, { [sql]: "select 1" }, decision).level === "allow") return { ...decision, reason: `${decision.reason}; SQL that only reads runs without asking` };
	return decision;
}

/** Why the SQL of a call that still asks can't be shown to only read, for the prompt. */
export function sqlNote(tool: CatalogTool, args: unknown): string | undefined {
	const sql = sqlInputOf(tool);
	const text = sql && args && typeof args === "object" ? (args as Record<string, unknown>)[sql] : undefined;
	if (typeof text !== "string") return undefined;
	const verdict = sqlOnlyReads(text);
	return verdict.reads ? undefined : `Plugboard couldn’t tell that this SQL only reads: ${verdict.why}.`;
}

/** Whether approving this tool again and again may turn into a rule that allows it. */
export function canLearn(config: PlugConfig, tool: CatalogTool, decision: Decision): boolean {
	if (decision.kind === "manage" || decision.kind === "destructive") return false;
	// The user's rule for exactly this tool is their decision; a pattern or the default is broader.
	if (decision.kind === "rule" && config.policy.rules[tool.id] !== undefined) return false;
	if (decision.kind !== "rule" && decision.kind !== "default" && decision.kind !== "read-only") return false;
	if (tool.annotations?.destructiveHint === true) return false;
	if (reviewTool(tool).flags.some((flag) => flag.type === "anything" || flag.type === "secrets")) return false;
	// A server the user made read-only never learns a write.
	if (decision.kind === "read-only" && nameVerbs(tool.name).write) return false;
	return true;
}

/** A tool Plugboard allowed because the user kept approving it, until they keep or undo it. */
export interface LearnedRule {
	toolId: string;
	server: string;
	/** The agent whose call was approved the last time. */
	client: string;
	at: number;
}

/**
 * The user's answers to approvals, so Plugboard can notice what they always allow, and the tools it
 * learned from them, so the app can offer to undo each one.
 */
export class ApprovalHistory {
	constructor(private readonly db: Database) {
		migrate(db, "approvals", [
			"create table approval_answers (tool_id text not null, client text not null, answer text not null, at integer not null)",
			"create index approval_answers_tool on approval_answers (tool_id, at desc)",
			"create table approval_learned (tool_id text primary key, server text not null, client text not null, at integer not null)",
		]);
	}

	record(toolId: string, client: string, answer: string, at = Date.now()): void {
		this.db.run("insert into approval_answers (tool_id, client, answer, at) values (?, ?, ?, ?)", [toolId, client, answer, at]);
		// Old answers teach nothing: keep a month.
		this.db.run("delete from approval_answers where at < ?", [at - STREAK_WINDOW_MS]);
	}

	/** How many times in a row (in the last month) the user approved this tool. A denial resets it. */
	streak(toolId: string, now = Date.now()): number {
		const rows = this.db
			.query<{ answer: string }, [string, number]>("select answer from approval_answers where tool_id = ? and at >= ? order by at desc, rowid desc limit 20")
			.all(toolId, now - STREAK_WINDOW_MS);
		let count = 0;
		for (const row of rows) {
			if (row.answer === "deny") break;
			count++;
		}
		return count;
	}

	/** Plugboard now allows this tool: remember it until the user keeps or undoes it. */
	learned(rule: LearnedRule): void {
		this.db.run("insert into approval_learned (tool_id, server, client, at) values (?, ?, ?, ?) on conflict(tool_id) do update set server = excluded.server, client = excluded.client, at = excluded.at", [
			rule.toolId,
			rule.server,
			rule.client,
			rule.at,
		]);
	}

	/** Learned tools the user hasn't kept or undone yet, newest first. */
	learnedRules(): LearnedRule[] {
		return this.db
			.query<{ tool_id: string; server: string; client: string; at: number }, []>("select tool_id, server, client, at from approval_learned order by at desc")
			.all()
			.map((row) => ({ toolId: row.tool_id, server: row.server, client: row.client, at: row.at }));
	}

	/** The user kept or undid it: stop showing it. False when it wasn't there. */
	settleLearned(toolId: string): boolean {
		return this.db.run("delete from approval_learned where tool_id = ?", [toolId]).changes > 0;
	}
}

/** "Allow for 8 hours", for one agent and one tool. */
export interface Grant {
	client: string;
	toolId: string;
	until: number;
}

/** "Allow for 8 hours": one agent, one tool, until it expires or the user stops it. Kept in state.db, so a restart keeps it. */
export class Grants {
	constructor(private readonly db: Database) {
		migrate(db, "approval_grants", ["create table approval_grants (client text not null, tool_id text not null, until integer not null, primary key (client, tool_id))"]);
	}

	grant(client: string, toolId: string, ms = GRANT_MS, now = Date.now()): void {
		this.db.run("insert into approval_grants (client, tool_id, until) values (?, ?, ?) on conflict(client, tool_id) do update set until = excluded.until", [client, toolId, now + ms]);
	}

	has(client: string, toolId: string, now = Date.now()): boolean {
		return this.db.query<{ one: number }, [string, string, number]>("select 1 as one from approval_grants where client = ? and tool_id = ? and until > ?").get(client, toolId, now) !== null;
	}

	/** The grants still running, soonest to end first. Drops the ones that ended. */
	list(now = Date.now()): Grant[] {
		this.db.run("delete from approval_grants where until <= ?", [now]);
		return this.db
			.query<{ client: string; tool_id: string; until: number }, []>("select client, tool_id, until from approval_grants order by until")
			.all()
			.map((row) => ({ client: row.client, toolId: row.tool_id, until: row.until }));
	}

	/** End a grant now. False when there was none. */
	revoke(client: string, toolId: string): boolean {
		return this.db.run("delete from approval_grants where client = ? and tool_id = ?", [client, toolId]).changes > 0;
	}
}

/**
 * One question per tool per script: the first call to a tool asks, and the script's other calls to
 * it (in parallel or later) share that answer. Destructive tools and Plugboard's own changes still
 * ask for each call, since each one may do something different and harder to undo.
 */
export function oncePerRun(approver: Approver): Approver {
	const asked = new Map<string, Promise<ApprovalOutcome>>();
	return (tool, args, decision, signal) => {
		if (tool.annotations?.destructiveHint === true || decision.kind === "manage") return approver(tool, args, decision, signal);
		const earlier = asked.get(tool.id);
		if (earlier) {
			return earlier.then((outcome) => (outcome.approved ? { ...outcome, detail: `${outcome.detail} earlier in this script` } : outcome));
		}
		const answer = approver(tool, args, decision, signal);
		asked.set(tool.id, answer);
		// A call that was cancelled or timed out says nothing about the next one.
		void answer.then((outcome) => {
			if (outcome.channel === "cancelled" || outcome.channel === "timeout") asked.delete(tool.id);
		});
		return answer;
	};
}
