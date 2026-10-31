import { setPolicyRule } from "../config/file.ts";
import { reviewServer, type ServerReview, type ToolReview } from "../policy/review.ts";
import { parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { emit } from "./output.ts";
import { c, heading, hint, plural, sym, toolId } from "./style.ts";

const USAGE = `Usage:
  plug review [server]                     a safety review of a server's tools (every server if none)
  plug review <server> --apply [id|n …]    apply its suggestions, all or the ones named; they only make things stricter`;

const KIND: Record<ToolReview["kind"], string> = { read: "reads only", change: "changes data", destructive: "can delete", unlabeled: "no label" };
const MARK: Record<string, (text: string) => string> = { anything: c.red, secrets: c.yellow, label: c.dim };

export async function reviewCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	const [name, ...picked] = args.positionals;
	const { config } = await ctx.config();
	if (name && !config.servers[name]) throw new UsageError(`No server named "${name}"`);

	if (args.booleans.has("apply")) {
		if (!name) throw new UsageError(USAGE);
		return apply(ctx, reviewServer(config, name, ctx.catalog.tools(name)), picked);
	}
	if (picked.length) throw new UsageError(USAGE);

	if (!name) {
		const reviews = Object.keys(config.servers).map((server) => reviewServer(config, server, ctx.catalog.tools(server)));
		emit(
			ctx,
			() =>
				reviews
					.map((r) => `${c.bold(r.server)}  ${r.total ? r.summary : c.dim("no tools loaded yet")}${r.suggestions.length ? `  ${c.yellow(plural(r.suggestions.length, "suggestion"))}` : ""}`)
					.join("\n") + `\n\n${hint("plug review <server> for the details")}`,
			{ reviews },
		);
		return 0;
	}

	const review = reviewServer(config, name, ctx.catalog.tools(name));
	emit(ctx, () => render(review), review);
	return 0;
}

function render(review: ServerReview): string {
	if (!review.total) return `${c.bold(review.server)}  ${c.dim("No tools loaded yet. Load them with: plug refresh")} ${review.server}`;
	const lines = [heading(review.server, review.readOnly ? "read-only" : undefined), review.summary];
	const flagged = review.tools.filter((t) => t.flags.length);
	if (flagged.length) {
		lines.push("", c.bold("Worth a look"));
		for (const tool of flagged) {
			lines.push(`  ${toolId(tool.id)}  ${c.dim(`${KIND[tool.kind]} · ${tool.on ? tool.level : "off"}`)}`);
			for (const flag of tool.flags) lines.push(`    ${(MARK[flag.type] ?? ((t: string) => t))(sym.bullet)} ${flag.text}`);
		}
	}
	if (review.suggestions.length) {
		lines.push("", c.bold("Suggestions"));
		review.suggestions.forEach((s, i) => lines.push(`  ${c.dim(`${i + 1}.`)} ${s.text}`));
		lines.push("", hint(`plug review ${review.server} --apply   applies ${review.suggestions.length === 1 ? "it" : review.suggestions.length === 2 ? "both" : `all ${review.suggestions.length}`} (each only makes things stricter)`));
	} else {
		lines.push("", `${sym.ok()} Nothing to suggest.`);
	}
	return lines.join("\n");
}

/** Apply suggestions: all of them, or those named by number or id. Each only makes a tool stricter. */
async function apply(ctx: Context, review: ServerReview, picked: string[]): Promise<number> {
	const chosen = picked.length
		? picked.map((key) => {
				const found = /^\d+$/.test(key) ? review.suggestions[Number(key) - 1] : review.suggestions.find((s) => s.id === key);
				if (!found) throw new UsageError(`No suggestion "${key}" for ${review.server}. See them with: plug review ${review.server}`);
				return found;
			})
		: review.suggestions;
	const applied: { tool: string; set: string }[] = [];
	for (const suggestion of chosen) {
		for (const change of suggestion.changes) {
			const { path } = await ctx.config();
			ctx.reloadConfig(await setPolicyRule(path, change.tool, change.set));
			applied.push(change);
		}
	}
	emit(
		ctx,
		() => (applied.length ? applied.map((a) => `${sym.ok()} ${toolId(a.tool)} ${a.set === "ask" ? "now asks first" : "is now blocked"}`).join("\n") : `${sym.ok()} Nothing to apply.`),
		{ applied },
	);
	return 0;
}
