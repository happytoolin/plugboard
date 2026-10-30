/**
 * Compile the daemon into one binary at dist/plug and sign it.
 *
 *   bun scripts/build.ts                 # host arch
 *   bun scripts/build.ts --universal     # arm64 + x64, joined with lipo
 *
 * The worker entry is a second entry point so Bun embeds it; quickjs.wasm is
 * embedded through its `with { type: "file" }` import.
 */
import { $ } from "bun";

const root = new URL("..", import.meta.url).pathname;
const entitlements = `${root}scripts/entitlements.plist`;
const entries = ["src/main.ts", "src/codemode/worker.ts"];

async function compile(target: string, outfile: string): Promise<void> {
	await $`bun build --compile --minify --target=${target} ${entries} --outfile ${outfile}`.cwd(root);
}

async function sign(file: string): Promise<void> {
	// Hardened runtime + JIT entitlements: what notarization will need later.
	// Ad-hoc identity ("-") until a Developer ID certificate exists.
	const identity = process.env.PLUG_SIGN_IDENTITY ?? "-";
	await $`codesign --force --sign ${identity} --options runtime --entitlements ${entitlements} ${file}`.cwd(root);
}

await $`mkdir -p dist`.cwd(root);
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
