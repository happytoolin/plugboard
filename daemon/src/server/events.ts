import type { EventName, PlugConfig } from "../config/types.ts";
import { PB } from "../trace/semconv.ts";
import { emitEvent } from "../trace/telemetry.ts";

/**
 * Event commands (PLAN.md §15a, part 4): a shell command of the user's, run by the daemon when
 * something happens that they may want to hear about away from the app. The command gets the event
 * as JSON on stdin and in PLUG_EVENT_JSON, and its fields as PLUG_EVENT, PLUG_SERVER, PLUG_TOOL,
 * PLUG_CLIENT, and PLUG_MESSAGE. It runs in the background, at most 15 seconds; its output goes to
 * the daemon's log. Only the user sets these: agents have no tool for them.
 */

const TIMEOUT_MS = 15_000;

export interface EventData {
	server?: string;
	tool?: string;
	client?: string;
	message?: string;
	[key: string]: unknown;
}

/** Run the command for an event, if one is set. Returns at once; failures are logged, never thrown. */
export function fireEvent(config: PlugConfig, name: EventName, data: EventData, run: typeof Bun.spawn = Bun.spawn): Promise<number | undefined> {
	const command = config.events[name];
	if (!command) return Promise.resolve(undefined);
	const payload = JSON.stringify({ event: name, at: new Date().toISOString(), ...data });
	const env: Record<string, string> = {
		...(process.env as Record<string, string>),
		PLUG_EVENT: name,
		PLUG_EVENT_JSON: payload,
		...(data.server ? { PLUG_SERVER: data.server } : {}),
		...(data.tool ? { PLUG_TOOL: data.tool } : {}),
		...(data.client ? { PLUG_CLIENT: data.client } : {}),
		...(data.message ? { PLUG_MESSAGE: String(data.message) } : {}),
	};
	try {
		const proc = run(["/bin/sh", "-c", command], { env, stdin: new Blob([payload]), stdout: "pipe", stderr: "pipe" });
		const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
		// Both pipes are read as the command runs: a full pipe would block it until the timeout.
		const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		return proc.exited.then(async (code) => {
			clearTimeout(timer);
			const [out, err] = (await output).map((text) => text.trim()) as [string, string];
			if (out) console.error(`[events] ${name}: ${out.slice(0, 500)}`);
			if (code !== 0) console.error(`[events] ${name}: the command exited with ${code}${err ? `: ${err.slice(0, 300)}` : ""}`);
			emitEvent("plugboard.event_command", { event: name, exitCode: code, ...(data.server ? { [PB.server]: data.server } : {}) }, code === 0 ? "info" : "warn");
			return code;
		});
	} catch (error) {
		console.error(`[events] ${name}: could not run the command: ${error instanceof Error ? error.message : String(error)}`);
		return Promise.resolve(undefined);
	}
}

const DOWN = new Set(["error", "needs-auth"]);

/** Turns health changes into server.down and server.up, once per change. */
export class HealthEvents {
	private down = new Set<string>();

	constructor(private readonly fire: (name: EventName, data: EventData) => void) {}

	update(server: string, state: string, message?: string): void {
		if (DOWN.has(state) && !this.down.has(server)) {
			this.down.add(server);
			this.fire("server.down", { server, message: message ?? state, state });
		} else if (state === "ok" && this.down.delete(server)) {
			this.fire("server.up", { server });
		}
	}
}

/** `{{name}}` placeholders filled from a prompt's arguments; a required one left out is an error. */
export function renderPrompt(text: string, declared: { name: string; required: boolean }[], given: Record<string, string> = {}): string {
	const missing = declared.filter((arg) => arg.required && !given[arg.name]?.trim()).map((arg) => arg.name);
	if (missing.length) throw new Error(`This prompt needs ${missing.join(", ")}`);
	return text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, name: string) => (Object.hasOwn(given, name) ? String(given[name]) : ""));
}
