import { CodemodeSandbox, type CodemodeSandboxOptions, loadQuickJSWasm } from "@earendil-works/pi-codemode";
import wasmPath from "quickjs-wasi/quickjs.wasm" with { type: "file" };

export type SandboxOptions = Omit<CodemodeSandboxOptions, "wasm" | "workerUrl">;

// In the compiled binary all modules live in Bun's embedded module graph. The
// worker is found by its source path relative to the common folder of the
// build's entry points (daemon/src/), not relative to this file.
const compiled = import.meta.url.includes("$bunfs");
const workerUrl = compiled ? "./codemode/worker.ts" : new URL("./worker.ts", import.meta.url);

/**
 * A pi-codemode sandbox that works both from source and inside the compiled
 * binary. The binary embeds `quickjs.wasm` and the worker entry, so both are
 * passed explicitly instead of letting pi-codemode look in node_modules.
 */
export function createSandbox(options: SandboxOptions): CodemodeSandbox {
	return new CodemodeSandbox({
		...options,
		wasm: loadQuickJSWasm(wasmPath),
		workerUrl,
	});
}
