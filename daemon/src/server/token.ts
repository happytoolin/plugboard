import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { tokenPath } from "../paths.ts";

/** The daemon's bearer token, created on first start. It never goes to upstream servers. */
export async function ensureToken(path = tokenPath()): Promise<string> {
	const existing = await readToken(path);
	if (existing) return existing;
	const token = randomBytes(32).toString("base64url");
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await Bun.write(path, `${token}\n`);
	await chmod(path, 0o600);
	return token;
}

export async function readToken(path = tokenPath()): Promise<string | undefined> {
	const file = Bun.file(path);
	if (!(await file.exists())) return undefined;
	const token = (await file.text()).trim();
	return token || undefined;
}

/** Constant-time check of an `Authorization: Bearer …` header. */
export function bearerMatches(header: string | null, token: string): boolean {
	const presented = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
	if (!presented) return false;
	const a = Buffer.from(presented);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}
