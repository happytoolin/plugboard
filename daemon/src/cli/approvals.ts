import type { PendingApproval } from "../policy/approvals.ts";
import { parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { findDaemon } from "./daemon-client.ts";
import { emit } from "./output.ts";
import { c, fields, heading, hint, plural, sym, toolId } from "./style.ts";

const USAGE = `Usage:
  plug approvals                 calls waiting for your answer
  plug approve <id> [--always]   let one call run (--always: also allow this tool from now on)
  plug deny <id>                 refuse it`;

/** `plug approvals`: what agents are waiting on, with everything needed to decide. */
export async function approvalsCommand(ctx: Context, argv: string[]): Promise<number> {
	if (parseArgs(argv).positionals.length) throw new UsageError(USAGE);
	const daemon = await requireDaemon(ctx);
	const response = await daemon.fetch("/api/approvals");
	if (!response.ok) throw new UsageError(`The daemon answered ${response.status}.`);
	const { pending } = (await response.json()) as { pending: PendingApproval[] };
	emit(
		ctx,
		() => {
			if (!pending.length) return `${sym.ok()} Nothing is waiting for you.`;
			const blocks = pending.map((approval) => {
				const left = Math.max(0, Math.round((approval.expiresAt - Date.now()) / 1000));
				return [
					heading(`${c.bold(approval.id)}  ${toolId(approval.toolId)}`, `${approval.client} · ${left}s left`),
					fields([
						["why", approval.why],
						["args", indent(approval.args)],
						["script", approval.script ? indent(approval.script.split("\n").slice(0, 12).join("\n")) : undefined],
					]),
				].join("\n");
			});
			return `${blocks.join("\n\n")}\n\n${hint(`plug approve <id> [--always] · plug deny <id> · ${plural(pending.length, "call")} waiting`)}`;
		},
		{ pending },
	);
	return 0;
}

export function approveCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	return answer(ctx, args.positionals, args.booleans.has("always") ? "always" : "once");
}

export function denyCommand(ctx: Context, argv: string[]): Promise<number> {
	return answer(ctx, parseArgs(argv).positionals, "deny");
}

async function answer(ctx: Context, positionals: string[], kind: "once" | "always" | "deny"): Promise<number> {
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
	const done = kind === "deny" ? `${sym.ok()} Denied ${c.bold(id)}.` : `${sym.ok()} Approved ${c.bold(id)}${body.savedRule ? ", and allowed that tool from now on" : kind === "always" ? c.dim(" (once: Plugboard's own changes are never allowed for good)") : ""}.`;
	emit(ctx, done, { id, answer: kind });
	return 0;
}

async function requireDaemon(ctx: Context) {
	const daemon = await findDaemon(ctx.path);
	if (!daemon) throw new UsageError("The daemon is not running, so nothing can be waiting. Start it with: plug daemon start");
	return daemon;
}

function indent(text: string): string {
	return text.split("\n").join("\n        ");
}
