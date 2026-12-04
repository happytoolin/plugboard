import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { stateDir } from "../paths.ts";
import { emitEvent } from "../trace/telemetry.ts";
import { createSecret, readSecret } from "./keychain.ts";

/**
 * Secrets vault: an AES-256-GCM encrypted JSON file whose key lives in the login keychain.
 *
 * Why not one keychain item per secret: `security -i` (the only way to pass a value without putting it
 * in argv) truncates lines at 4096 characters, so values over about 2 KB fail, and OAuth state is
 * often larger. With one small key in the keychain the protection is the same and there is no limit.
 *
 * Several processes use the vault at once (the daemon, `plug` commands, standalone `plug mcp`), so
 * every write re-reads the file under a lock file, and reads reload when the file changed on disk.
 * Otherwise a long-lived process would write its stale copy back and delete newer secrets, or put
 * back an OAuth refresh token the provider had already rotated.
 */

const KEY_ACCOUNT = "vault-key";
const VERSION = 1;
const LOCK_WAIT_MS = 10_000;
/** A lock older than this belongs to a process that died mid-write. */
const STALE_LOCK_MS = 30_000;

interface VaultFile {
	v: number;
	iv: string;
	tag: string;
	data: string;
}

export class Vault {
	private keyLoad: Promise<Buffer> | undefined;
	private entries: Record<string, string> | undefined;
	/** mtime and size of the file the cached entries came from. */
	private loadedFrom: string | undefined;
	private writes: Promise<void> = Promise.resolve();

	constructor(private readonly file = join(stateDir(), "vault.enc")) {}

	async get(name: string): Promise<string | undefined> {
		return (await this.load())[name];
	}

	async set(name: string, value: string): Promise<void> {
		await this.mutate((entries) => {
			entries[name] = value;
		});
	}

	async delete(name: string): Promise<void> {
		await this.mutate((entries) => {
			delete entries[name];
		});
	}

	async names(): Promise<string[]> {
		return Object.keys(await this.load()).sort();
	}

	private async mutate(change: (entries: Record<string, string>) => void): Promise<void> {
		const next = this.writes.then(() =>
			this.withLock(async () => {
				// Re-read inside the lock: another process may have written since our last read.
				const entries = { ...(await this.readFile()) };
				change(entries);
				await this.save(entries);
			}),
		);
		this.writes = next.catch(() => undefined);
		await next;
	}

	private async withLock<T>(task: () => Promise<T>): Promise<T> {
		const lock = `${this.file}.lock`;
		await mkdir(join(this.file, ".."), { recursive: true, mode: 0o700 });
		const started = Date.now();
		const deadline = started + LOCK_WAIT_MS;
		let staleRemoved = false;
		for (;;) {
			try {
				const handle = await open(lock, "wx", 0o600);
				await handle.writeFile(String(process.pid));
				await handle.close();
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
				// A stale lock that can't be removed is waited on like a live one: never retried without a pause.
				if (age > STALE_LOCK_MS && (await unlink(lock).then(() => true, () => false))) {
					staleRemoved = true;
					continue;
				}
				if (Date.now() > deadline) {
					emitEvent("plugboard.vault.lock_timeout", { waited_ms: Date.now() - started }, "error");
					throw new Error(`The vault is locked by another process (${lock})`);
				}
				await Bun.sleep(25);
			}
		}
		// Contention between processes is what this lock exists for; make it visible when it happens.
		const waited = Date.now() - started;
		if (waited > 50 || staleRemoved) emitEvent("plugboard.vault.lock_wait", { waited_ms: waited, stale_lock_removed: staleRemoved }, "warn");
		try {
			return await task();
		} finally {
			await unlink(lock).catch(() => undefined);
		}
	}

	/**
	 * The vault key, loaded once per process. Concurrent callers share one load, and creating the key
	 * never overwrites one another process made first: without both, two first runs each wrote their
	 * own key and one vault became unreadable.
	 */
	private getKey(): Promise<Buffer> {
		this.keyLoad ??= this.loadKey().catch((error) => {
			this.keyLoad = undefined;
			throw error;
		});
		return this.keyLoad;
	}

	private async loadKey(): Promise<Buffer> {
		let stored = await readSecret(KEY_ACCOUNT);
		if (!stored) {
			const fresh = randomBytes(32).toString("base64");
			stored = (await createSecret(KEY_ACCOUNT, fresh)) ? fresh : await readSecret(KEY_ACCOUNT);
			if (!stored) throw new Error("Could not create or read the vault key in the keychain");
		}
		const key = Buffer.from(stored, "base64");
		if (key.length !== 32) throw new Error("Vault key in the keychain is not 32 bytes");
		return key;
	}

	/** Cached entries, reloaded whenever the file on disk changed. */
	private async load(): Promise<Record<string, string>> {
		const signature = await this.signature();
		if (this.entries && signature === this.loadedFrom) return this.entries;
		return this.readFile();
	}

	private async signature(): Promise<string> {
		return stat(this.file).then((s) => `${s.mtimeMs}:${s.size}`, () => "missing");
	}

	private async readFile(): Promise<Record<string, string>> {
		const signature = await this.signature();
		const handle = Bun.file(this.file);
		let entries: Record<string, string> = {};
		if (await handle.exists()) {
			const parsed = (await handle.json()) as VaultFile;
			if (parsed.v !== VERSION) throw new Error(`Unsupported vault version ${parsed.v}`);
			const decipher = createDecipheriv("aes-256-gcm", await this.getKey(), Buffer.from(parsed.iv, "base64"));
			decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
			const plain = Buffer.concat([decipher.update(Buffer.from(parsed.data, "base64")), decipher.final()]);
			entries = JSON.parse(plain.toString("utf8")) as Record<string, string>;
		}
		this.entries = entries;
		this.loadedFrom = signature;
		return entries;
	}

	private async save(entries: Record<string, string>): Promise<void> {
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", await this.getKey(), iv);
		const data = Buffer.concat([cipher.update(JSON.stringify(entries), "utf8"), cipher.final()]);
		const body: VaultFile = { v: VERSION, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
		const tmp = `${this.file}.${process.pid}.tmp`;
		await Bun.write(tmp, JSON.stringify(body));
		await chmod(tmp, 0o600);
		await rename(tmp, this.file);
		this.entries = entries;
		this.loadedFrom = await this.signature();
	}
}

let shared: Vault | undefined;

/** The process-wide vault. */
export function vault(): Vault {
	shared ??= new Vault();
	return shared;
}
