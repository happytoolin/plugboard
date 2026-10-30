/**
 * Secrets in the macOS login keychain, through /usr/bin/security.
 *
 * Why the CLI and not a native binding: it needs no native dependency, it works
 * from the compiled binary and from source alike, and item ACLs name the
 * Apple-signed `security` tool, so rebuilding `plug` never triggers keychain
 * prompts. Tradeoff: any process running as you can read these items through
 * `security`, the same exposure as a 0600 file. See PLAN.md §8.
 */

import { existsSync } from "node:fs";

export const KEYCHAIN_SERVICE = "dev.plugboard";

let loginKeychainPath: Promise<string | undefined> | undefined;

/**
 * The user's login keychain, passed to every `security` command by path. Without a path, `security`
 * finds the default keychain through $HOME, so a process started with another HOME (the tests, some
 * launchers) found none, and macOS asked the user to create one ("Keychain Not Found"). The home
 * directory in the account record (`id -P`) does not follow $HOME.
 */
function loginKeychain(): Promise<string | undefined> {
	loginKeychainPath ??= (async () => {
		const proc = Bun.spawn(["/usr/bin/id", "-P"], { stdout: "pipe", stderr: "ignore" });
		const home = (await new Response(proc.stdout).text()).split(":")[8]?.trim();
		if (!home || /["\n]/.test(home)) return undefined;
		for (const name of ["login.keychain-db", "login.keychain"]) {
			const path = `${home}/Library/Keychains/${name}`;
			if (existsSync(path)) return path;
		}
		return undefined;
	})();
	return loginKeychainPath;
}

const withKeychain = async (args: string[]) => {
	const keychain = await loginKeychain();
	return keychain ? [...args, keychain] : args;
};

/** `PLUG_KEYCHAIN_SERVICE` overrides the service name, so tests never touch the real item. */
function service(): string {
	const name = process.env.PLUG_KEYCHAIN_SERVICE ?? KEYCHAIN_SERVICE;
	if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw new Error(`Invalid PLUG_KEYCHAIN_SERVICE: ${name}`);
	return name;
}

const ACCOUNT = /^[A-Za-z0-9._:@-]{1,200}$/;
const NOT_FOUND = 44;
/** errSecDuplicateItem: `add-generic-password` without -U found the item already there. */
const ALREADY_EXISTS = 45;
// `security -w` prints ASCII values as-is but non-ASCII values as hex, so a
// read cannot tell them apart. Values are stored as ASCII base64 instead.
const ENCODED = "b64:";

function checkAccount(account: string): void {
	if (!ACCOUNT.test(account)) throw new Error(`Invalid keychain account name: ${JSON.stringify(account)}`);
}

async function run(args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(["/usr/bin/security", ...args], {
		stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

/** Read a secret, or undefined when it does not exist. */
export async function readSecret(account: string): Promise<string | undefined> {
	checkAccount(account);
	const { code, stdout, stderr } = await run(await withKeychain(["find-generic-password", "-s", service(), "-a", account, "-w"]));
	if (code === NOT_FOUND) return undefined;
	if (code !== 0) throw new Error(`keychain read failed (${code}): ${stderr.trim()}`);
	const stored = stdout.replace(/\n$/, "");
	return stored.startsWith(ENCODED) ? Buffer.from(stored.slice(ENCODED.length), "base64").toString("utf8") : stored;
}

/**
 * Create or replace a secret. The value goes to `security -i` on stdin as hex
 * (`-X`), so it never appears in the process list and needs no quoting.
 */
export async function writeSecret(account: string, value: string): Promise<void> {
	checkAccount(account);
	const stored = ENCODED + Buffer.from(value, "utf8").toString("base64");
	const hex = Buffer.from(stored, "ascii").toString("hex");
	const keychain = await loginKeychain();
	const command = `add-generic-password -U -s ${service()} -a ${account} -l "Plugboard ${account}" -X ${hex}${keychain ? ` "${keychain}"` : ""}\n`;
	const { code, stderr } = await run(["-i"], command);
	if (code !== 0 || stderr.trim()) throw new Error(`keychain write failed (${code}): ${stderr.trim()}`);
}

/**
 * Create a secret only if it does not exist yet. Returns false when another process created it first,
 * so concurrent first runs agree on one value instead of each overwriting the other's (with -U,
 * colliding writes also make macOS cancel the authorization or show a prompt).
 */
export async function createSecret(account: string, value: string): Promise<boolean> {
	checkAccount(account);
	const stored = ENCODED + Buffer.from(value, "utf8").toString("base64");
	const hex = Buffer.from(stored, "ascii").toString("hex");
	const keychain = await loginKeychain();
	const command = `add-generic-password -s ${service()} -a ${account} -l "Plugboard ${account}" -X ${hex}${keychain ? ` "${keychain}"` : ""}\n`;
	const { code, stderr } = await run(["-i"], command);
	if (code === ALREADY_EXISTS || /already exists/i.test(stderr)) return false;
	if (code !== 0 || stderr.trim()) throw new Error(`keychain create failed (${code}): ${stderr.trim()}`);
	return true;
}

/** Delete a secret. Deleting a missing secret is not an error. */
export async function deleteSecret(account: string): Promise<void> {
	checkAccount(account);
	const { code, stderr } = await run(await withKeychain(["delete-generic-password", "-s", service(), "-a", account]));
	if (code !== 0 && code !== NOT_FOUND) throw new Error(`keychain delete failed (${code}): ${stderr.trim()}`);
}
