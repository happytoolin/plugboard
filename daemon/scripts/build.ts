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

/**
 * An executable is a copy of Bun with our code in it, and Bun is nearly all of its size. `trim` leaves out the parts no code
 * here can reach. Its proof stops at code it can't follow (a dependency looks up a global by name, another falls back to
 * `new Function`), so the big parts nothing here uses are named. Using one anyway throws ERR_FEATURE_REMOVED, which is what
 * `bun run test:binary` looks for: the test suite, run against the built plug.
 */
const UNUSED = ["bundler", "test", "image", "sql", "redis", "ffi", "inspector", "profiler", "shell"];

async function compile(target: string, outfile: string): Promise<void> {
	const compile = { target, outfile: `${root}${outfile}`, trim: { remove: UNUSED } };
	// The types of Bun installed here don't know `trim` yet.
	const { success, logs } = await Bun.build({ entrypoints: entries.map((entry) => `${root}${entry}`), minify: true, compile } as unknown as Bun.BuildConfig);
	if (!success) throw new AggregateError(logs, `Could not compile ${outfile}`);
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
