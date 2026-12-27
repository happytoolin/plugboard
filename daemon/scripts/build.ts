/**
 * Compile the daemon into one binary at dist/plug and sign it.
 *
 *   bun scripts/build.ts                 # host arch
 *   bun scripts/build.ts --universal     # arm64 + x64, joined with lipo
 *
 * The worker entry is a second entry point so Bun embeds it; quickjs.wasm is
 * embedded through its `with { type: "file" }` import. dist/THIRD_PARTY_NOTICES.txt goes with it.
 */
import { $ } from "bun";
import { notices } from "./notices.ts";

const root = new URL("..", import.meta.url).pathname;
const entitlements = `${root}scripts/entitlements.plist`;
const entries = ["src/main.ts", "src/codemode/worker.ts"];

async function compile(target: string, outfile: string): Promise<void> {
	await $`bun build --compile --minify --target=${target} ${entries} --outfile ${outfile}`.cwd(root);
}

async function sign(file: string): Promise<void> {
	// Hardened runtime + JIT entitlements: what notarization needs.
	// Ad-hoc identity ("-") unless PLUG_SIGN_IDENTITY names a certificate (a Developer ID for
	// releases), which also gets the secure timestamp notarization needs.
	const identity = process.env.PLUG_SIGN_IDENTITY || "-";
	const timestamp = identity === "-" ? [] : ["--timestamp"];
	await $`codesign --force --sign ${identity} --options runtime ${timestamp} --entitlements ${entitlements} ${file}`.cwd(root);
}

await $`mkdir -p dist`.cwd(root);
await Bun.write(`${root}dist/THIRD_PARTY_NOTICES.txt`, notices());
if (process.argv.includes("--universal")) {
	await compile("bun-darwin-arm64", "dist/plug-arm64");
	await compile("bun-darwin-x64", "dist/plug-x64");
	await $`lipo -create -output dist/plug dist/plug-arm64 dist/plug-x64`.cwd(root);
	await $`rm dist/plug-arm64 dist/plug-x64`.cwd(root);
} else {
	await compile(process.arch === "arm64" ? "bun-darwin-arm64" : "bun-darwin-x64", "dist/plug");
}
await sign("dist/plug");
await $`ls -lh dist/plug`.cwd(root);
