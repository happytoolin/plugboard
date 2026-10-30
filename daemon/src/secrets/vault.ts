import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmod, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { stateDir } from "../paths.ts";
import { readSecret, writeSecret } from "./keychain.ts";

/**
 * Secrets vault: an AES-256-GCM encrypted JSON file whose key lives in the
 * login keychain.
 *
 * Why not one keychain item per secret: `security -i` (the only way to pass a
 * value without putting it in argv) truncates lines at 4096 characters, so
 * values over about 2 KB fail, and OAuth state is often larger. With one small
 * key in the keychain the protection is the same, there is no size limit, and
 * a read costs one subprocess per process instead of one per secret.
 */

const KEY_ACCOUNT = "vault-key";
const VERSION = 1;

interface VaultFile {
	v: number;
	iv: string;
	tag: string;
	data: string;
}

export class Vault {
	private key: Buffer | undefined;
	private entries: Record<string, string> | undefined;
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
		const next = this.writes.then(async () => {
			const entries = { ...(await this.load()) };
			change(entries);
			await this.save(entries);
			this.entries = entries;
		});
		this.writes = next.catch(() => undefined);
		await next;
	}

	private async getKey(): Promise<Buffer> {
		if (this.key) return this.key;
		const stored = await readSecret(KEY_ACCOUNT);
		if (stored) {
			this.key = Buffer.from(stored, "base64");
		} else {
			this.key = randomBytes(32);
			await writeSecret(KEY_ACCOUNT, this.key.toString("base64"));
		}
		if (this.key.length !== 32) throw new Error("Vault key in the keychain is not 32 bytes");
		return this.key;
	}

	private async load(): Promise<Record<string, string>> {
		if (this.entries) return this.entries;
		const handle = Bun.file(this.file);
		if (!(await handle.exists())) {
			this.entries = {};
			return this.entries;
		}
		const parsed = (await handle.json()) as VaultFile;
		if (parsed.v !== VERSION) throw new Error(`Unsupported vault version ${parsed.v}`);
		const decipher = createDecipheriv("aes-256-gcm", await this.getKey(), Buffer.from(parsed.iv, "base64"));
		decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
		const plain = Buffer.concat([decipher.update(Buffer.from(parsed.data, "base64")), decipher.final()]);
		this.entries = JSON.parse(plain.toString("utf8")) as Record<string, string>;
		return this.entries;
	}

	private async save(entries: Record<string, string>): Promise<void> {
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", await this.getKey(), iv);
		const data = Buffer.concat([cipher.update(JSON.stringify(entries), "utf8"), cipher.final()]);
		const body: VaultFile = { v: VERSION, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
		const dir = join(this.file, "..");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.file}.${process.pid}.tmp`;
		await Bun.write(tmp, JSON.stringify(body));
		await chmod(tmp, 0o600);
		await rename(tmp, this.file);
	}
}

let shared: Vault | undefined;

/** The process-wide vault. */
export function vault(): Vault {
	shared ??= new Vault();
	return shared;
}
