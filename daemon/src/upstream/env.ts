import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { stateDir } from "../paths.ts";

/**
 * Login-shell environment snapshot for stdio servers.
 *
 * launchd starts the daemon with a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin),
 * so `npx`, `uvx`, mise and nix binaries are missing. We run the user's shell
 * once as a login + interactive shell, which loads .zprofile and .zshrc, and
 * keep only an allowlist: shells often export API keys, and the snapshot is a
 * plain file.
 */

const KEEP = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TMPDIR|XDG_[A-Z_]+|NIX_[A-Z_]+|MISE_[A-Z_]+|VOLTA_HOME|NVM_DIR|PNPM_HOME|BUN_INSTALL|DENO_INSTALL)$/;
const START = "__PLUG_ENV_START__";
const END = "__PLUG_ENV_END__";

export interface EnvSnapshot {
	capturedAt: string;
	shell: string;
	env: Record<string, string>;
}

export function envSnapshotPath(): string {
	return join(stateDir(), "env.json");
}

export async function captureLoginEnv(shell = process.env.SHELL ?? "/bin/zsh", timeoutMs = 15_000): Promise<EnvSnapshot> {
	const proc = Bun.spawn([shell, "-l", "-i", "-c", `printf '%s\\n' ${START}; env -0; printf '\\n%s\\n' ${END}`], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		env: { HOME: process.env.HOME ?? "", USER: process.env.USER ?? "", TERM: "dumb" },
	});
	const timer = setTimeout(() => proc.kill(), timeoutMs);
	const out = await new Response(proc.stdout).text();
	clearTimeout(timer);
	await proc.exited;
	const start = out.indexOf(`${START}\n`);
	const end = out.lastIndexOf(`\n${END}`);
	if (start === -1 || end === -1) throw new Error(`Could not read the environment from ${shell} (timed out or no output)`);
	const env: Record<string, string> = {};
	for (const pair of out.slice(start + START.length + 1, end).split("\0")) {
		const eq = pair.indexOf("=");
		if (eq > 0 && KEEP.test(pair.slice(0, eq))) env[pair.slice(0, eq)] = pair.slice(eq + 1);
	}
	if (!env.PATH) throw new Error(`${shell} reported no PATH`);
	return { capturedAt: new Date().toISOString(), shell, env };
}

export async function saveEnvSnapshot(snapshot: EnvSnapshot, file = envSnapshotPath()): Promise<void> {
	await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
	await Bun.write(file, JSON.stringify(snapshot, null, 2));
	await chmod(file, 0o600);
}

export async function loadEnvSnapshot(file = envSnapshotPath()): Promise<EnvSnapshot | undefined> {
	const handle = Bun.file(file);
	return (await handle.exists()) ? ((await handle.json()) as EnvSnapshot) : undefined;
}
