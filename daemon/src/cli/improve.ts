import { computeInsights, effectOf, renderInsights, summarize, windowMs } from "../improve/insights.ts";
import { type Improvement, ImprovementError, printable, type Proposal } from "../improve/store.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { ago, emit } from "./output.ts";
import { c, formatHelp, heading, hint, sym } from "./style.ts";

/**
 * `plug insights` and `plug improve`: what keeps going wrong with tools, and the notes, recipes, and
 * views agents proposed to fix it. Agents propose (with Plugboard's tools, or `plug improve propose`
 * from a shell); only the user approves.
 */

const INSIGHTS_USAGE = `Usage:
  plug insights [--since 7d] [--tool <id>]   failing tools, repeated failures, slow tools, large results,
                                             scripts that repeat, searches that found nothing, and how
                                             approved improvements worked out (at most 14 days back)`;

const IMPROVE_USAGE = `Usage:
  plug improve                               proposals waiting for you, and what you approved
  plug improve show <id>                     one in full: a recipe's code, a view's fields, the agent's reason
  plug improve approve <id…>                 approve: every agent sees it from now on
  plug improve reject <id…>                  reject a proposal
  plug improve rm <id…>                      remove an approved note, recipe, or view
  plug improve propose note <tool> <text>    propose (for agents with a shell; --reason TEXT)
  plug improve propose view <tool> <field…>
  plug improve propose recipe <name> <file.js|-> --description TEXT [--params '{json schema}']`;

export async function insightsCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["since", "tool"] });
	if (args.positionals.length) throw new UsageError(INSIGHTS_USAGE);
	const window = flag(args, "since") ?? "7d";
	let since: number;
	try {
		since = Date.now() - windowMs(window);
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : String(error));
	}
	const tool = flag(args, "tool");
	const insights = computeInsights({ log: ctx.log, usage: ctx.usage, improvements: ctx.improvements, catalog: ctx.catalog }, { since, ...(tool ? { tool } : {}) });
	emit(ctx, () => renderInsights(insights, { window, style: { bold: c.bold, dim: c.dim, red: c.red, yellow: c.yellow } }), insights);
	return 0;
}

const KIND_LABEL: Record<Improvement["kind"], string> = { note: "note", recipe: "recipe", view: "view" };

function line(item: Improvement): string {
	return `  ${c.bold(item.id)}  ${printable(summarize(item))}`;
}

function detail(item: Improvement): string {
	const lines = [heading(item.id, `${KIND_LABEL[item.kind]} · ${item.status}`), `${c.dim("proposed by")} ${item.by} ${c.dim(ago(item.createdAt))}${item.approvedAt ? `${c.dim(", approved")} ${c.dim(ago(item.approvedAt))}` : ""}`];
	if (item.reason) lines.push(`${c.dim("reason (the agent's words):")} ${printable(item.reason)}`);
	if (item.kind === "note") lines.push("", `${c.dim("tool")} ${item.tool}`, printable(item.text));
	if (item.kind === "view") lines.push("", `${c.dim("tool")} ${item.tool}`, `${c.dim("keeps")} ${printable(item.fields.join(", "))}`, c.dim("Direct calls (call) return only these fields; scripts still get the full result."));
	if (item.kind === "recipe" && item.remove) {
		lines.push("", `${c.dim("Approving it removes the recipe")} ${item.name} ${c.dim(`(${item.replaces}), so agents can no longer run it. Its code:`)}`, printable(item.code));
	} else if (item.kind === "recipe") {
		if (item.replaces && item.status === "pending") lines.push("", c.dim(`A new version of ${item.name}: approving it replaces ${item.replaces} (plug improve show ${item.replaces} shows the current code).`));
		lines.push("", printable(item.description), `${c.dim("calls")} ${item.uses.join(", ")}`, `${c.dim("params")} ${JSON.stringify(item.params)}`, "", c.dim("code (args in scope):"), printable(item.code));
		lines.push("", c.dim("Each call inside follows your policies and approvals, as in any script."));
	}
	return lines.join("\n");
}

export async function improveCommand(ctx: Context, argv: string[]): Promise<number> {
	const [sub = "ls", ...rest] = argv;
	if (sub === "help" || sub === "--help" || sub === "-h") {
		console.log(formatHelp(IMPROVE_USAGE));
		return 0;
	}
	const store = ctx.improvements;
	try {
		switch (sub) {
			case "ls":
			case "list": {
				const items = store.all();
				const pending = items.filter((item) => item.status === "pending");
				const approved = items.filter((item) => item.status === "approved");
				const runs = ctx.log.since(Date.now() - 14 * 86_400_000);
				emit(
					ctx,
					() => {
						if (store.problem) return `${sym.fail()} ${store.problem}`;
						if (items.length === 0) return `Nothing proposed yet. ${hint("Ask your agent to improve your tools (in Claude Code: /mcp__plugboard__improve), or see plug insights")}`;
						const out: string[] = [];
						if (pending.length) {
							out.push(c.bold(`Waiting for you (${pending.length})`));
							for (const item of pending) out.push(line(item), `    ${c.dim(`by ${printable(item.by)} ${ago(item.createdAt)}${item.reason ? `: “${printable(item.reason)}”` : ""}`)}`);
							out.push("", hint("plug improve show <id>   then   plug improve approve <id>  or  plug improve reject <id>"));
						}
						if (approved.length) {
							if (out.length) out.push("");
							out.push(c.bold(`Approved (${approved.length})`));
							for (const item of approved) out.push(line(item), `    ${c.dim(effectOf(item, runs).summary)}`);
						}
						return out.join("\n");
					},
					items.map((item) => ({ ...item, ...(item.status === "approved" ? { effect: effectOf(item, runs) } : {}) })),
				);
				return 0;
			}
			case "show": {
				const ids = need(rest, "show");
				const items = ids.map((id) => found(ctx, id));
				emit(ctx, () => items.map(detail).join("\n\n"), items.length === 1 ? items[0] : items);
				return 0;
			}
			case "approve": {
				const done: Improvement[] = [];
				for (const id of need(rest, "approve")) done.push(await store.approve(id, ctx.toolLookup));
				emit(ctx, () => done.map((item) => `${sym.ok()} ${item.id} approved: ${summarize(item)}`).join("\n"), done);
				return 0;
			}
			case "reject":
			case "rm":
			case "remove": {
				const done: Improvement[] = [];
				for (const id of need(rest, sub)) {
					const item = found(ctx, id);
					if (sub === "reject" && item.status !== "pending") throw new UsageError(`${item.id} is already approved. Remove it with: plug improve rm ${item.id}`);
					done.push(await store.remove(item.id));
				}
				emit(ctx, () => done.map((item) => `${sym.ok()} ${item.id} ${item.status === "pending" ? "rejected" : "removed"}`).join("\n"), done);
				return 0;
			}
			case "propose":
				return propose(ctx, rest);
			default:
				throw new UsageError(`Unknown subcommand: plug improve ${sub}\n\n${formatHelp(IMPROVE_USAGE)}`);
		}
	} catch (error) {
		if (error instanceof ImprovementError) throw new UsageError(error.message);
		throw error;
	}
}

async function propose(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["reason", "description", "params"] });
	const [kind, target, ...more] = args.positionals;
	const reason = flag(args, "reason");
	let proposal: Proposal;
	if (kind === "note" && target && more.length) proposal = { kind, tool: target, text: more.join(" "), ...(reason ? { reason } : {}) };
	else if (kind === "view" && target && more.length) proposal = { kind, tool: target, fields: more, ...(reason ? { reason } : {}) };
	else if (kind === "recipe" && target && more.length === 1) {
		const file = more[0] as string;
		const code = file === "-" ? await Bun.stdin.text() : await Bun.file(file).text();
		const raw = flag(args, "params");
		let params: Record<string, unknown> | undefined;
		if (raw) {
			try {
				params = JSON.parse(raw) as Record<string, unknown>;
			} catch {
				throw new UsageError("--params must be a JSON Schema object");
			}
		}
		proposal = { kind, name: target, description: flag(args, "description") ?? "", code, ...(params ? { params } : {}), ...(reason ? { reason } : {}) };
	} else throw new UsageError(IMPROVE_USAGE);
	// Recipes may call other recipes: make sure the catalog has them.
	(await ctx.runner(false)).syncRecipes();
	const item = await ctx.improvements.propose(proposal, "cli", ctx.toolLookup);
	emit(ctx, () => `${sym.ok()} Proposed ${item.id}: ${summarize(item)}\n${hint(`The user approves it with: plug improve approve ${item.id}`)}`, item);
	return 0;
}

function need(ids: string[], verb: string): string[] {
	if (ids.length === 0) throw new UsageError(`Usage: plug improve ${verb} <id…>   (ids from plug improve)`);
	return ids;
}

function found(ctx: Context, id: string): Improvement {
	const item = ctx.improvements.get(id);
	if (!item) throw new UsageError(`No proposal or improvement "${id}". List them with: plug improve`);
	return item;
}
