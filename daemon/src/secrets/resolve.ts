import { vault } from "./vault.ts";

/**
 * `${secret:NAME}` (the vault), `${env:NAME}` (this process's environment), and `${cmd:COMMAND}` (the
 * trimmed stdout of a shell command, such as `op read op://vault/item/field`).
 *
 * Under launchd the daemon's environment is nearly empty, so `${env:…}` is mostly for the CLI;
 * prefer `${secret:…}` for anything the daemon needs.
 */

const REFERENCE = /\$\{(secret|env|cmd):([^}]*)\}/g;
export const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CMD_TTL_MS = 5 * 60_000;
const CMD_TIMEOUT_MS = 10_000;
const CMD_MAX_BYTES = 1024 * 1024;

export class SecretReferenceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecretReferenceError";
	}
}

export function secretAccount(name: string): string {
	if (!SECRET_NAME.test(name)) throw new SecretReferenceError(`Invalid secret name "${name}": use letters, digits, ".", "_" and "-"`);
	return `secret:${name}`;
}

export function hasReferences(value: string): boolean {
	return new RegExp(REFERENCE.source).test(value);
}

/** Names of the `${secret:…}` references in a value, for `plug doctor` and missing-secret hints. */
export function secretNames(value: string): string[] {
	return [...value.matchAll(new RegExp(REFERENCE.source, "g"))].filter((m) => m[1] === "secret").map((m) => m[2] as string);
}

interface CachedOutput {
	value: Promise<string>;
	expiresAt: number;
}

export class SecretResolver {
	private commands = new Map<string, CachedOutput>();

	constructor(
		private readonly env: Record<string, string | undefined> = process.env,
		/**
		 * Environment for `${cmd:…}`: the login-shell snapshot, so `op` and friends are on PATH even
		 * under launchd, whose PATH is only /usr/bin:/bin:/usr/sbin:/sbin.
		 */
		private readonly commandEnv: Record<string, string> | (() => Promise<Record<string, string>>) = Object.fromEntries(
			Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
		),
	) {}

	async resolve(value: string): Promise<string> {
		const matches = [...value.matchAll(new RegExp(REFERENCE.source, "g"))];
		if (matches.length === 0) return value;
		const replacements = await Promise.all(matches.map((m) => this.lookup(m[1] as "secret" | "env" | "cmd", m[2] as string)));
		let index = 0;
		return value.replace(new RegExp(REFERENCE.source, "g"), () => replacements[index++] as string);
	}

	async resolveRecord(record: Record<string, string>): Promise<Record<string, string>> {
		const entries = await Promise.all(Object.entries(record).map(async ([key, value]) => [key, await this.resolve(value)] as const));
		return Object.fromEntries(entries);
	}

	/** Drop cached command output, for example after the user re-authenticated `op`. */
	clearCommandCache(): void {
		this.commands.clear();
	}

	private async lookup(kind: "secret" | "env" | "cmd", key: string): Promise<string> {
		if (kind === "secret") {
			const value = await vault().get(secretAccount(key));
			if (value === undefined) throw new SecretReferenceError(`Secret "${key}" is not set. Run: plug secret set ${key}`);
			return value;
		}
		if (kind === "env") {
			const value = this.env[key];
			if (value === undefined) throw new SecretReferenceError(`Environment variable ${key} is not set for the Plugboard process`);
			return value;
		}
		return this.command(key);
	}

	private command(command: string): Promise<string> {
		const cached = this.commands.get(command);
		if (cached && cached.expiresAt > Date.now()) return cached.value;
		const value = this.runCommand(command);
		const entry = { value, expiresAt: Date.now() + CMD_TTL_MS };
		this.commands.set(command, entry);
		// A failure is not cached: the next call tries again.
		value.catch(() => {
			if (this.commands.get(command) === entry) this.commands.delete(command);
		});
		return value;
	}

	private async runCommand(command: string): Promise<string> {
		const env = typeof this.commandEnv === "function" ? await this.commandEnv() : this.commandEnv;
		const proc = Bun.spawn(["/bin/sh", "-c", command], {
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const timer = setTimeout(() => proc.kill(), CMD_TIMEOUT_MS);
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		clearTimeout(timer);
		if (code !== 0) {
			throw new SecretReferenceError(`\${cmd:…} failed (exit ${code})${stderr.trim() ? `: ${stderr.trim().slice(0, 200)}` : ""}`);
		}
		if (Buffer.byteLength(stdout) > CMD_MAX_BYTES) throw new SecretReferenceError("${cmd:…} printed more than 1 MiB");
		return stdout.trim();
	}
}
