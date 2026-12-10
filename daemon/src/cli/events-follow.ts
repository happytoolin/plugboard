import type { EventSubscription, InboxEvent, StoredEventType } from "../catalog/events.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { findDaemon } from "./daemon-client.ts";
import { ago, emit } from "./output.ts";
import { c, hint, sym } from "./style.ts";

const USAGE = `Usage:
  plug events [server]                       event types servers offer, and the ones you follow
  plug events follow <server> <event> [arg=value…] [--quiet] [--command]
                                             follow one: the app shows each event (--quiet: no
                                             notification), and --command runs your server.event command
  plug events on|off <id>                    follow it again, or pause it
  plug events rm <id>                        stop following it (its kept events go too)
  plug events recent [-n 20] [--server S]    events that came in`;

interface Feed {
	types: StoredEventType[];
	subscriptions: EventSubscription[];
	events: InboxEvent[];
}

/** `plug events`: server events (MCP Events extension) you follow, through the daemon. */
export async function eventsCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["n", "server"] });
	const [verb, ...rest] = args.positionals;
	const daemon = await findDaemon(ctx.path);
	if (!daemon) throw new UsageError("Events are followed by the daemon, which is not running. Start it with: plug daemon start");
	const call = async <T>(path: string, body?: unknown): Promise<T> => {
		const response = await daemon.fetch(path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
		const value = (await response.json().catch(() => ({}))) as T & { error?: string };
		if (!response.ok) throw new UsageError(value.error ?? `The daemon answered ${response.status}.`);
		return value;
	};

	if (verb === "follow") {
		const [server, name, ...pairs] = rest;
		if (!server || !name) throw new UsageError(USAGE);
		const subscription = await call<EventSubscription & { created: boolean }>("/api/events/subscriptions", {
			server,
			name,
			arguments: argumentsOf(pairs),
			notify: !args.booleans.has("quiet"),
			command: args.booleans.has("command"),
		});
		emit(ctx, () => `${subscription.status === "stopped" ? sym.fail() : sym.ok()} ${subscription.created ? "Following" : "Already following"} ${c.bold(`${server} ${name}`)} ${c.dim(`(${subscription.id})`)}${subscription.error ? `: ${c.red(subscription.error)}` : subscription.mode ? c.dim(` by ${subscription.mode}`) : ""}`, subscription);
		return subscription.status === "stopped" ? 1 : 0;
	}
	if (verb === "on" || verb === "off" || verb === "rm") {
		const [id] = rest;
		if (!id || rest.length > 1) throw new UsageError(USAGE);
		const body = verb === "rm" ? { remove: true } : { enabled: verb === "on" };
		const result = await call<unknown>(`/api/events/subscriptions/${encodeURIComponent(id)}`, body);
		emit(ctx, `${sym.ok()} ${verb === "rm" ? "Stopped following" : verb === "on" ? "Following again:" : "Paused"} ${c.bold(id)}.`, result);
		return 0;
	}
	if (verb === "recent") {
		const limit = Number(flag(args, "n") ?? 20);
		const server = flag(args, "server");
		const feed = await call<Feed>("/api/events");
		const events = feed.events.filter((event) => !server || event.server === server).slice(0, Number.isFinite(limit) && limit > 0 ? limit : 20);
		emit(
			ctx,
			() => (events.length ? events.map((event) => `${c.dim(ago(event.receivedAt))}  ${c.bold(`${event.server} ${event.name}`)}${event.gap ? c.yellow(" (some skipped before)") : ""}  ${clip(JSON.stringify(event.data), 160)}`).join("\n") : `${sym.ok()} No events yet.`),
			events,
		);
		return 0;
	}
	if (verb !== undefined && rest.length > 0) throw new UsageError(USAGE);
	const server = verb;
	const feed = await call<Feed>("/api/events");
	const types = feed.types.filter((type) => !server || type.server === server);
	const subscriptions = feed.subscriptions.filter((sub) => !server || sub.server === server);
	emit(
		ctx,
		() => {
			if (!types.length && !subscriptions.length) return `${sym.ok()} ${server ? `${server} offers no events.` : "No server offers events yet."}`;
			const lines = types.map((type) => {
				const mine = subscriptions.filter((sub) => sub.server === type.server && sub.name === type.name);
				const follows = mine.map((sub) => `\n    ${sub.enabled ? (sub.status === "stopped" ? sym.fail() : sym.ok()) : c.dim("○")} ${c.dim(sub.id)} ${Object.keys(sub.arguments).length ? JSON.stringify(sub.arguments) : c.dim("(no arguments)")} ${c.dim(`${sub.enabled ? sub.status : "paused"}${sub.mode ? ` by ${sub.mode}` : ""}${sub.createdBy !== "user" ? `, made by ${sub.createdBy}` : ""}`)}${sub.error ? ` ${c.red(sub.error)}` : ""}`).join("");
				return `${c.bold(`${type.server} ${type.name}`)}${type.description ? `  ${c.dim(type.description)}` : ""}${type.delivery.includes("poll") || type.delivery.includes("push") ? "" : c.yellow(" (webhook only: can't be followed)")}${follows}`;
			});
			return `${lines.join("\n")}\n\n${hint("plug events follow <server> <event> [arg=value…] · plug events recent")}`;
		},
		{ types, subscriptions },
	);
	return 0;
}

/** `arg=value` pairs: JSON values when they parse (numbers, true, lists), else text. */
function argumentsOf(pairs: string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const pair of pairs) {
		const at = pair.indexOf("=");
		if (at <= 0) throw new UsageError(`"${pair}" is not arg=value.\n${USAGE}`);
		const raw = pair.slice(at + 1);
		try {
			out[pair.slice(0, at)] = JSON.parse(raw);
		} catch {
			out[pair.slice(0, at)] = raw;
		}
	}
	return out;
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
