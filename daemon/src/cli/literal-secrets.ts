import { hasReferences, secretAccount } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";

/**
 * Keep credentials out of the config file: header and env values that look like secrets are moved to
 * the vault and replaced with `${secret:NAME}`. A `Bearer ` or `Basic ` prefix stays in the config.
 */

const SECRET_KEY = /(authorization|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|cookie|credential)/i;
const SCHEME = /^(Bearer|Basic|Token)\s+(.+)$/i;

export interface MovedSecret {
	key: string;
	secret: string;
}

function secretNameFor(server: string, key: string): string {
	return `${server}-${key}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Returns the record to write to the config and the secrets that were moved. */
export async function moveLiteralSecrets(server: string, record: Record<string, string>): Promise<{ record: Record<string, string>; moved: MovedSecret[] }> {
	const out: Record<string, string> = {};
	const moved: MovedSecret[] = [];
	for (const [key, value] of Object.entries(record)) {
		if (!SECRET_KEY.test(key) || hasReferences(value) || value.trim() === "") {
			out[key] = value;
			continue;
		}
		const name = secretNameFor(server, key);
		const scheme = SCHEME.exec(value);
		await vault().set(secretAccount(name), scheme ? (scheme[2] as string) : value);
		out[key] = scheme ? `${scheme[1]} \${secret:${name}}` : `\${secret:${name}}`;
		moved.push({ key, secret: name });
	}
	return { record: out, moved };
}
