import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { LAUNCH_AGENT_LABEL, launchAgentPath, logDir, selfCommand, stateDir } from "../paths.ts";
import { startDaemon } from "../server/daemon.ts";
import { captureLoginEnv, loadEnvSnapshot, saveEnvSnapshot } from "../upstream/env.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { findDaemon } from "./daemon-client.ts";
import { emit } from "./output.ts";

const USAGE = `Usage: plug daemon <command>
  run         run in the foreground (what launchd runs)
  install     install the LaunchAgent and start it (starts at login, restarts on crash)
  uninstall   stop it and remove the LaunchAgent
  start|stop|restart
  status      is it installed, running, and answering?
  logs [-n 50] [-f]`;

const xml = (text: string) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string);
const uid = () => process.getuid?.() ?? 501;
const service = () => `gui/${uid()}/${LAUNCH_AGENT_LABEL}`;

async function launchctl(...args: string[]): Promise<{ code: number; out: string }> {
	const proc = Bun.spawn(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out: `${out}${err}` };
}

function plist(command: string[], logFile: string, configPath: string): string {
	// Pass the config path whenever it is not the default, so `plug daemon install --config X` sticks.
	const custom = configPath !== join(homedir(), ".config", "plugboard", "config.jsonc") ? configPath : undefined;
	const env = Object.entries({ PLUG_HOME: process.env.PLUG_HOME, PLUG_CONFIG: custom }).filter((e): e is [string, string] => Boolean(e[1]));
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>
	<key>ProgramArguments</key>
	<array>${[...command, "daemon", "run"].map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>10</integer>
	<key>StandardOutPath</key><string>${xml(logFile)}</string>
	<key>StandardErrorPath</key><string>${xml(logFile)}</string>${
		env.length
			? `\n\t<key>EnvironmentVariables</key>\n\t<dict>${env.map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("")}</dict>`
			: ""
	}
</dict>
</plist>
`;
}

async function waitForHealth(ctx: Context, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await findDaemon(ctx.path)) return true;
		await Bun.sleep(250);
	}
	return false;
}

async function status(ctx: Context): Promise<Record<string, unknown>> {
	const installed = await Bun.file(launchAgentPath()).exists();
	const printed = installed ? await launchctl("print", service()) : { code: 1, out: "" };
	const pid = /\bpid = (\d+)/.exec(printed.out)?.[1];
	const daemon = await findDaemon(ctx.path);
	let health: unknown;
	if (daemon) health = await (await fetch(`${daemon.base}/api/health`)).json();
	return { installed, loaded: printed.code === 0, ...(pid ? { pid: Number(pid) } : {}), answering: Boolean(daemon), ...(daemon ? { url: `${daemon.base}/mcp`, health } : {}), plist: launchAgentPath(), log: join(logDir(), "daemon.log") };
}

export async function daemonCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["lines"], aliases: { n: "lines" } });
	const [action = "status"] = args.positionals;

	if (action === "run") {
		const daemon = await startDaemon({ configPath: ctx.path });
		await new Promise<void>((resolve) => {
			process.once("SIGTERM", resolve);
			process.once("SIGINT", resolve);
		});
		await daemon.stop();
		return 0;
	}

	if (action === "install") {
		const command = selfCommand();
		const logFile = join(logDir(), "daemon.log");
		await mkdir(logDir(), { recursive: true });
		await mkdir(stateDir(), { recursive: true, mode: 0o700 });
		// stdio servers need the login shell's PATH; launchd gives the daemon almost none.
		if (!(await loadEnvSnapshot())) await saveEnvSnapshot(await captureLoginEnv());
		await Bun.write(launchAgentPath(), plist(command, logFile, ctx.path));
		await launchctl("bootout", service());
		const boot = await launchctl("bootstrap", `gui/${uid()}`, launchAgentPath());
		if (boot.code !== 0) throw new Error(`launchctl bootstrap failed: ${boot.out.trim()}`);
		const up = await waitForHealth(ctx, 15_000);
		const daemon = up ? await findDaemon(ctx.path) : undefined;
		const fromSource = command.length > 1;
		emit(
			ctx,
			[
				daemon ? `Plugboard daemon is running: ${daemon.base}/mcp` : "Installed, but the daemon is not answering yet. Check: plug daemon logs",
				`  runs: ${command.join(" ")} daemon run`,
				fromSource ? "  note: this runs from source (bun + main.ts); install from the compiled binary for a stable setup" : undefined,
				`  LaunchAgent: ${launchAgentPath()}`,
			]
				.filter(Boolean)
				.join("\n"),
			{ installed: true, running: up, command },
		);
		return up ? 0 : 1;
	}

	if (action === "uninstall") {
		await launchctl("bootout", service());
		await rm(launchAgentPath(), { force: true });
		emit(ctx, "Stopped the daemon and removed its LaunchAgent.", { installed: false });
		return 0;
	}

	if (action === "start" || action === "stop" || action === "restart") {
		if (!(await Bun.file(launchAgentPath()).exists())) throw new UsageError("The daemon is not installed. Run: plug daemon install   (or plug daemon run for the foreground)");
		if (action === "stop") await launchctl("bootout", service());
		else if (action === "start") await launchctl("bootstrap", `gui/${uid()}`, launchAgentPath());
		else await launchctl("kickstart", "-k", service());
		const up = action === "stop" ? false : await waitForHealth(ctx, 15_000);
		emit(ctx, action === "stop" ? "Stopped." : up ? "Running." : "Started, but not answering yet. Check: plug daemon logs", { action, running: up });
		return action === "stop" || up ? 0 : 1;
	}

	if (action === "status") {
		const s = await status(ctx);
		emit(
			ctx,
			() =>
				[
					s.answering ? `running, answering at ${s.url}` : s.loaded ? "loaded, but not answering" : s.installed ? "installed, not running (plug daemon start)" : "not installed (plug daemon install)",
					s.pid ? `pid ${s.pid}` : undefined,
					`log: ${s.log}`,
				]
					.filter(Boolean)
					.join("\n"),
			s,
		);
		return s.answering ? 0 : 1;
	}

	if (action === "logs") {
		const logFile = join(logDir(), "daemon.log");
		if (!(await Bun.file(logFile).exists())) throw new UsageError(`No log yet at ${logFile}`);
		const tail = Bun.spawn(["tail", "-n", flag(args, "lines") ?? "50", ...(args.booleans.has("f") || args.booleans.has("follow") ? ["-f"] : []), logFile], { stdout: "inherit", stderr: "inherit" });
		return tail.exited;
	}

	throw new UsageError(USAGE);
}
