import { afterAll } from "bun:test";

/**
 * Tests use their own keychain service, so the vault key they create and read is never the real
 * `dev.plugboard` item. Spawned `plug` processes inherit the variable. The test item is removed at the end.
 */
const SERVICE = "dev.plugboard.test";
process.env.PLUG_KEYCHAIN_SERVICE = SERVICE;
// Approval requests must never launch the real Mac app from a test daemon.
process.env.PLUG_NO_APP = "1";

afterAll(() => {
	Bun.spawnSync(["/usr/bin/security", "delete-generic-password", "-s", SERVICE, "-a", "vault-key"], { stdout: "ignore", stderr: "ignore" });
});
