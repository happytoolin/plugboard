/**
 * Build and install `plug` for this user: `bun run install-local` (from daemon/).
 *
 *   1. compile and sign dist/plug
 *   2. copy it to ~/.local/bin/plug (or $PLUG_BIN_DIR) by writing a new file and renaming it over
 *      the old one
 *   3. restart the daemon if its LaunchAgent is installed, so it runs the new binary
 *
 * Step 2 matters: macOS caches a signed binary's code signature per file, so overwriting the file
 * in place (cp onto it) gets every later run, and the running daemon, killed with SIGKILL. A rename
 * gives the new binary its own file.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const root = new URL("..", import.meta.url).pathname;
const binDir = process.env.PLUG_BIN_DIR ?? join(homedir(), ".local", "bin");
const target = join(binDir, "plug");
const staging = join(binDir, `.plug.${process.pid}.new`);

await $`bun scripts/build.ts`.cwd(root).quiet();
await $`mkdir -p ${binDir}`;
await $`/bin/cp -f ${join(root, "dist", "plug")} ${staging}`;
await $`chmod 755 ${staging}`;
await $`/bin/mv -f ${staging} ${target}`;
await $`codesign --verify --strict ${target}`;
console.log(`Installed ${target} (${(await $`${target} version`.text()).trim()})`);

const plist = join(homedir(), "Library", "LaunchAgents", "dev.plugboard.daemon.plist");
if (await Bun.file(plist).exists()) {
	await $`${target} daemon restart`;
} else {
	console.log("The daemon is not installed. To run it at login: plug daemon install");
}
