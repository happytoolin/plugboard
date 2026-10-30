import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteSecret, readSecret, writeSecret } from "../secrets/keychain.ts";
import { Vault } from "../secrets/vault.ts";

/**
 * M0 spike: round-trip a throwaway secret through the login keychain, then a
 * large value through the vault (in a temp file, with the real vault key).
 */
export async function keychainSpike(): Promise<number> {
	const account = "spike:roundtrip";
	const value = `tést "quoted" $value ${Date.now()} \\ end`;
	await writeSecret(account, value);
	const back = await readSecret(account);
	await writeSecret(account, `${value} v2`);
	const updated = await readSecret(account);
	await deleteSecret(account);
	const gone = await readSecret(account);
	const keychainOk = back === value && updated === `${value} v2` && gone === undefined;

	const dir = await mkdtemp(join(tmpdir(), "plug-vault-"));
	let vaultOk = false;
	let mode = "";
	try {
		const file = join(dir, "vault.enc");
		const big = "x".repeat(20_000) + "é";
		await new Vault(file).set("oauth:big", big);
		await new Vault(file).set("other", "v");
		const fresh = new Vault(file);
		vaultOk = (await fresh.get("oauth:big")) === big && (await fresh.get("other")) === "v";
		mode = ((await stat(file)).mode & 0o777).toString(8);
		vaultOk &&= !(await Bun.file(file).text()).includes("xxxx");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
	const ok = keychainOk && vaultOk && mode === "600";
	console.log(JSON.stringify({ ok, keychainOk, vaultOk, vaultFileMode: mode }));
	return ok ? 0 : 1;
}
