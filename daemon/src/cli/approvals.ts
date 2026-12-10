import type { PendingApproval, PendingQuestion } from "../policy/approvals.ts";
import type { Grant, LearnedRule } from "../policy/smart.ts";
import { parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { findDaemon } from "./daemon-client.ts";
import { emit } from "./output.ts";
import { c, fields, heading, hint, plural, sym, toolId } from "./style.ts";

const USAGE = `Usage:
  plug approvals                 calls and server questions waiting for your answer
  plug approve <id> [--8h|--always]   let one call run (--8h: this agent may run this tool for 8 hours;
                                      --always: allow this tool from now on)
  plug deny <id>                 refuse it`;

const ANSWER_USAGE = `Usage:
  plug answer <id> [field=value…]   fill in a server's form (plug approvals shows its fields)
  plug answer <id>                  a server's link: open it in your browser
  plug answer <id> --decline        say no
  plug answer <id> --cancel         leave it unanswered`;

/** `plug approvals`: what agents are waiting on, with everything needed to decide. */
export async function approvalsCommand(ctx: Context, argv: string[]): Promise<number> {
	if (parseArgs(argv).positionals.length) throw new UsageError(USAGE);
	const daemon = await requireDaemon(ctx);
	const response = await daemon.fetch("/api/approvals");
	if (!response.ok) throw new UsageError(`The daemon answered ${response.status}.`);
	const { pending, questions = [], learned = [], grants = [] } = (await response.json()) as { pending: PendingApproval[]; questions?: PendingQuestion[]; learned?: LearnedRule[]; grants?: Grant[] };
	emit(
		ctx,
		() => {
			// What runs without asking because of earlier answers, and how to take it back.
			const standing = [
				...learned.map((rule) => `${sym.ok()} Now allowed: ${toolId(rule.toolId)} ${c.dim(`(you kept approving it; to ask again: plug policy set ${rule.toolId} ask)`)}`),
				...grants.map((grant) => `${sym.ok()} ${grant.client} may run ${toolId(grant.toolId)} until ${new Date(grant.until).toLocaleTimeString()}`),
			].join("\n");
			if (!pending.length && !questions.length) return `${sym.ok()} Nothing is waiting for you.${standing ? `\n\n${standing}` : ""}`;
			const blocks = pending.map((approval) => {
				const left = Math.max(0, Math.round((approval.expiresAt - Date.now()) / 1000));
				return [
					heading(`${c.bold(approval.id)}  ${toolId(approval.toolId)}`, `${approval.client} · ${left}s left`),
					fields([
						["why", approval.why],
						["args", indent(approval.args)],
						["script", approval.script ? indent(approval.script.split("\n").slice(0, 12).join("\n")) : undefined],
						["asked", approval.askedIn ? `also in ${approval.askedIn}'s window; the first answer counts` : undefined],
					]),
				].join("\n");
			});
			const asked = questions.map((question) => {
				const left = Math.max(0, Math.round((question.expiresAt - Date.now()) / 1000));
				return [
					heading(`${c.bold(question.id)}  ${c.bold(question.server)} asks`, `${question.client ?? "no agent"} · ${left}s left`),
					fields([
						["message", indent(question.message)],
						["fields", question.mode === "form" ? indent(describeFields(question.schema)) : undefined],
						["link", question.url ? `${c.bold(question.host ?? "")}  ${c.dim(question.url)}` : undefined],
						["tool", question.toolId],
						["asked", question.askedIn ? `also in ${question.askedIn}'s window; the first answer counts` : undefined],
					]),
				].join("\n");
			});
			const hints = [
				...(pending.length ? [`plug approve <id> [--8h|--always] · plug deny <id> · ${plural(pending.length, "call")} waiting`] : []),
				...(questions.length ? [`plug answer <id> [field=value…] · --decline · ${plural(questions.length, "question")} waiting`] : []),
			];
			return `${[...blocks, ...asked].join("\n\n")}\n\n${hints.map((line) => hint(line)).join("\n")}${standing ? `\n\n${standing}` : ""}`;
		},
		{ pending, questions, learned, grants },
	);
	return 0;
}

export function approveCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	if (args.booleans.has("always") && args.booleans.has("8h")) throw new UsageError(USAGE);
	return answer(ctx, args.positionals, args.booleans.has("always") ? "always" : args.booleans.has("8h") ? "session" : "once");
}

export function denyCommand(ctx: Context, argv: string[]): Promise<number> {
	return answer(ctx, parseArgs(argv).positionals, "deny");
}

async function answer(ctx: Context, positionals: string[], kind: "once" | "session" | "always" | "deny"): Promise<number> {
	const [id] = positionals;
	if (!id || positionals.length > 1) throw new UsageError(USAGE);
	// Approving is the user's call. An agent's shell usually has no terminal; refusing there keeps a
	// casual "plug approve" by the agent from approving its own request. (Denying is always fine.)
	if (kind !== "deny" && !process.stdin.isTTY) {
		throw new UsageError("plug approve only works in a terminal, run by you. Use the Plugboard app, or run it yourself in Terminal.");
	}
	const daemon = await requireDaemon(ctx);
	const response = await daemon.fetch(`/api/approvals/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ answer: kind, channel: "cli" }) });
	const body = (await response.json().catch(() => ({}))) as { error?: string; savedRule?: boolean };
	if (!response.ok) throw new UsageError(body.error ?? `The daemon answered ${response.status}.`);
	const done = kind === "deny" ? `${sym.ok()} Denied ${c.bold(id)}.` : `${sym.ok()} Approved ${c.bold(id)}${body.savedRule ? ", and allowed that tool from now on" : kind === "session" ? ", and allowed that tool for this agent for 8 hours" : kind === "always" ? c.dim(" (once: Plugboard's own changes are never allowed for good)") : ""}.`;
	emit(ctx, done, { id, answer: kind });
	return 0;
}

/**
 * `plug answer <id>`: answer an upstream server's question. A form takes `field=value` pairs, typed by
 * the form's fields; a link opens in the browser. Like approving, answering yes needs you at a terminal.
 */
export async function answerCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	const [id, ...pairs] = args.positionals;
	if (!id) throw new UsageError(ANSWER_USAGE);
	const action = args.booleans.has("decline") ? "decline" : args.booleans.has("cancel") ? "cancel" : "accept";
	if (action === "accept" && !process.stdin.isTTY) {
		throw new UsageError("plug answer only works in a terminal, run by you. Use the Plugboard app, or run it yourself in Terminal.");
	}
	const daemon = await requireDaemon(ctx);
	const listed = (await (await daemon.fetch("/api/approvals")).json()) as { questions?: PendingQuestion[] };
	const question = listed.questions?.find((q) => q.id === id);
	if (!question) throw new UsageError(`No question ${id} is waiting: it was answered, timed out, or cancelled. See plug approvals.`);
	let content: Record<string, unknown> | undefined;
	if (action === "accept" && question.mode === "form") {
		content = formValues(question.schema, pairs);
	} else if (pairs.length) {
		throw new UsageError(action === "accept" ? "A link takes no fields: plug answer <id> opens it." : `--${action} takes no fields.`);
	}
	// A link: open it for the user, who finishes there. The server's next step checks it was done.
	if (action === "accept" && question.mode === "url" && question.url && process.platform === "darwin") {
		Bun.spawn(["/usr/bin/open", question.url], { stdout: "ignore", stderr: "ignore" });
	}
	const response = await daemon.fetch(`/api/questions/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ action, ...(content ? { content } : {}) }) });
	const body = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new UsageError(body.error ?? `The daemon answered ${response.status}.`);
	const done =
		action !== "accept"
			? `${sym.ok()} Told ${c.bold(question.server)} ${action === "decline" ? "no" : "you left it"}.`
			: question.mode === "url"
				? `${sym.ok()} Opened ${c.bold(question.host ?? question.url ?? "the link")}; finish there.`
				: `${sym.ok()} Sent your answer to ${c.bold(question.server)}.`;
	emit(ctx, done, { id, action, ...(content ? { content } : {}) });
	return 0;
}

type Field = { type?: string; title?: string; description?: string; enum?: unknown[]; oneOf?: { const?: unknown; title?: string }[]; items?: { enum?: unknown[]; anyOf?: { const?: unknown }[] } };

function fieldsOf(schema: Record<string, unknown> | undefined): { properties: Record<string, Field>; required: string[] } {
	return { properties: (schema?.properties ?? {}) as Record<string, Field>, required: Array.isArray(schema?.required) ? (schema.required as string[]) : [] };
}

/** A form's fields, one per line: name, type or choices, and whether it is required. */
function describeFields(schema: Record<string, unknown> | undefined): string {
	const { properties, required } = fieldsOf(schema);
	const lines = Object.entries(properties).map(([name, field]) => {
		const choices = field.enum ?? field.oneOf?.map((option) => option.const) ?? field.items?.enum ?? field.items?.anyOf?.map((option) => option.const);
		const kind = choices ? choices.map(String).join(" | ") : (field.type ?? "string");
		return `${name}=<${kind}>${required.includes(name) ? "" : c.dim(" (optional)")}${field.title || field.description ? c.dim(`  ${field.title ?? field.description}`) : ""}`;
	});
	return lines.length ? lines.join("\n") : c.dim("(none: answering says yes)");
}

/** `field=value` pairs as the form's types: numbers, booleans, comma-separated lists. */
export function formValues(schema: Record<string, unknown> | undefined, pairs: string[]): Record<string, unknown> {
	const { properties, required } = fieldsOf(schema);
	const values: Record<string, unknown> = {};
	for (const pair of pairs) {
		const at = pair.indexOf("=");
		if (at <= 0) throw new UsageError(`"${pair}" is not field=value.\n${ANSWER_USAGE}`);
		const name = pair.slice(0, at);
		const raw = pair.slice(at + 1);
		const field = properties[name];
		if (!field) throw new UsageError(`The form has no field "${name}". Its fields: ${Object.keys(properties).join(", ") || "(none)"}`);
		if (field.type === "boolean") {
			if (!/^(true|false|yes|no)$/i.test(raw)) throw new UsageError(`${name} is true or false, not "${raw}".`);
			values[name] = /^(true|yes)$/i.test(raw);
		} else if (field.type === "number" || field.type === "integer") {
			const number = Number(raw);
			if (raw.trim() === "" || !Number.isFinite(number) || (field.type === "integer" && !Number.isInteger(number))) throw new UsageError(`${name} is ${field.type === "integer" ? "a whole number" : "a number"}, not "${raw}".`);
			values[name] = number;
		} else if (field.type === "array") {
			values[name] = raw.split(",").map((item) => item.trim()).filter(Boolean);
		} else {
			values[name] = raw;
		}
	}
	const missing = required.filter((name) => !(name in values));
	if (missing.length) throw new UsageError(`Fill in ${missing.join(", ")}: plug answer <id> ${missing.map((name) => `${name}=…`).join(" ")}`);
	return values;
}

async function requireDaemon(ctx: Context) {
	const daemon = await findDaemon(ctx.path);
	if (!daemon) throw new UsageError("The daemon is not running, so nothing can be waiting. Start it with: plug daemon start");
	return daemon;
}

function indent(text: string): string {
	return text.split("\n").join("\n        ");
}
