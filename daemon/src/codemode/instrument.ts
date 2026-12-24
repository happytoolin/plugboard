/**
 * Wraps an agent's script before it runs, to add two things to the sandbox:
 *
 * - Recipes: approved saved scripts, as `recipes.<name>(args)` and `tools.recipes__<name>(args)`.
 *   They run in the same sandbox as the script, so every tool call inside them goes through the same
 *   policy, approvals, limits, and traces as the script's own calls.
 * - Namespaces: `tools.linear.list_issues(args)` as well as `tools.linear__list_issues(args)`, with
 *   "did you mean" for a misspelled tool within its server. A server's own name works too (`tools["ops-prod"]`).
 * - What scripts reach for that has another name here: `tools.search`, `search`, `call`, and timers
 *   (`sleep`, `setTimeout`), which wait on the host for a limited time.
 * - Field tracking: which fields of each tool's result the script reads, reported at the end through
 *   the host function `__plugboardFields`. Reading a value whole (returning it, JSON.stringify, passing
 *   it to a tool) reads every field in it, which is what the model or the next tool then sees.
 *
 * pi-codemode runs the code as `(async (tools, console) => {CODE\n})`. The script goes inside an inner
 * async function, so its own declarations cannot clash with ours, and its line numbers stay the same:
 * everything added before it is on its first line, everything else after it.
 */

export const FIELDS_GLOBAL = "__plugboardFields";
/** Host function behind `sleep` and `setTimeout`. */
export const SLEEP_GLOBAL = "__plugboardSleep";
/** How the host hands over a result it opened (see envelope.ts): the data, and the text it came in. */
export const OPENED_KEY = "__plugboardOpened";

export interface RecipeSource {
	name: string;
	code: string;
}

/** Most distinct field paths reported per script: past this, results are no longer wrapped. */
const MAX_PATHS = 400;
/** List items wrapped per list: the fields of the first ones are enough, and the rest stay fast. */
const MAX_ITEMS = 50;

const HELPERS = `function __pbInit(base, recipes) {
	const own = Object.prototype.hasOwnProperty;
	const used = new Map();
	const cache = new WeakMap();
	let count = 0;
	function note(tool, path) {
		let set = used.get(tool);
		if (!set) {
			set = new Set();
			used.set(tool, set);
		}
		if (count < ${MAX_PATHS} && !set.has(path)) {
			set.add(path);
			count++;
		}
	}
	function wrap(tool, value, path) {
		if (value === null || typeof value !== "object" || count >= ${MAX_PATHS}) return value;
		const known = cache.get(value);
		if (known) return known;
		const list = Array.isArray(value);
		const proxy = new Proxy(value, {
			get(target, key, receiver) {
				const item = Reflect.get(target, key, receiver);
				if (typeof key !== "string" || (list && key === "length")) return item;
				const field = Reflect.getOwnPropertyDescriptor(target, key);
				if (!field || !("value" in field)) return item;
				const next = list ? path + "[]" : path ? path + "." + key : key;
				// Frozen properties must read back unchanged (a Proxy rule), and items past the first few aren't wrapped.
				if (item === null || typeof item !== "object" || (!field.configurable && !field.writable) || (list && Number(key) >= ${MAX_ITEMS})) {
					note(tool, next || "[]");
					return item;
				}
				return wrap(tool, item, next);
			},
		});
		cache.set(value, proxy);
		return proxy;
	}
	// The data itself, with the server's own text still at .result (unlisted, so output shows only the data).
	function opened(value) {
		if (value === null || typeof value !== "object" || !own.call(value, "${OPENED_KEY}")) return value;
		const { data, text } = value.${OPENED_KEY};
		if (!("result" in data)) Object.defineProperty(data, "result", { value: text, enumerable: false, configurable: true, writable: true });
		return data;
	}
	const wrappers = new Map();
	const call = (key) => {
		if (key.startsWith("recipes__") && own.call(recipes, key.slice(9))) return recipes[key.slice(9)];
		const fn = base[key];
		if (typeof fn !== "function") return fn;
		// The same function each time: tools.x === tools.x, as before.
		let wrapper = wrappers.get(key);
		if (!wrapper) {
			wrapper = (args) => fn(args).then((value) => wrap(key, opened(value), ""));
			wrappers.set(key, wrapper);
		}
		return wrapper;
	};
	// What scripts reach for that has another name here, or the agent has as a tool of its own.
	const words = (query, options) => (query !== null && typeof query === "object" ? searchTools(query.query, query) : searchTools(query, options));
	const run = (id, args) => (id !== null && typeof id === "object" ? tools[id.tool](id.args) : tools[id](args));
	const aliases = { search: words, searchTools: words, describe: (id) => describeTool(id), describeTool: (id) => describeTool(id), call: run };
	const cancelled = new Set();
	let timers = 0;
	const sleep = (ms) => ${SLEEP_GLOBAL}(Number(ms) || 0);
	const later = (fn, ms, ...args) => {
		const id = ++timers;
		sleep(ms).then(() => {
			if (cancelled.delete(id)) return;
			// Nothing awaits a timer's callback, so its error would vanish: say it in the output.
			const failed = (error) => console.error("Error in a setTimeout callback: " + (error instanceof Error ? error.name + ": " + error.message : String(error)));
			try {
				Promise.resolve(fn(...args)).catch(failed);
			} catch (error) {
				failed(error);
			}
		});
		return id;
	};
	const globals = { sleep, setTimeout: later, clearTimeout: (id) => void cancelled.add(id), search: words, call: run };
	const recipeIds = Object.keys(recipes).map((name) => "recipes__" + name);
	// Servers as namespaces: tools.linear.list_issues is tools.linear__list_issues.
	let spaces;
	function namespaces() {
		if (spaces) return spaces;
		spaces = new Map();
		for (const id of [...Reflect.ownKeys(base), ...recipeIds]) {
			if (typeof id !== "string") continue;
			const at = id.indexOf("__");
			if (at <= 0) continue;
			const name = id.slice(0, at);
			if (!spaces.has(name)) spaces.set(name, new Map());
			const members = spaces.get(name);
			if (!members.has(id.slice(at + 2))) members.set(id.slice(at + 2), id);
		}
		return spaces;
	}
	function distance(a, b) {
		const row = Array.from({ length: b.length + 1 }, (_, i) => i);
		for (let i = 1; i <= a.length; i++) {
			let previous = row[0];
			row[0] = i;
			for (let j = 1; j <= b.length; j++) {
				const kept = row[j];
				row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
				previous = kept;
			}
		}
		return row[b.length];
	}
	function missing(space, key, names) {
		const want = key.toLowerCase();
		const close = names
			.map((name) => ({ name, d: name.toLowerCase().includes(want) || want.includes(name.toLowerCase()) ? 0 : distance(want, name.toLowerCase()) }))
			.filter((x) => x.d <= Math.max(2, Math.floor(want.length / 4)))
			.sort((a, b) => a.d - b.d)
			.slice(0, 5)
			.map((x) => "tools." + space + "." + x.name);
		let message = "tools." + space + "." + key + " does not exist.";
		if (close.length) message += " Did you mean " + close.join(", ") + "?";
		else if (names.length <= 30) message += " " + space + " has: " + names.join(", ") + ".";
		else message += ' searchTools("' + key + '", { server: "' + space + '" }) finds its tools.';
		return new TypeError(message);
	}
	const spaceProxies = new Map();
	function space(name) {
		let proxy = spaceProxies.get(name);
		if (proxy) return proxy;
		const members = namespaces().get(name);
		proxy = new Proxy(Object.create(null), {
			get(_, key) {
				if (typeof key !== "string" || key === "then" || key === "toJSON") return undefined;
				const id = members.get(key);
				if (id) return call(id);
				throw missing(name, key, [...members.keys()]);
			},
			has(_, key) {
				return members.has(key);
			},
			ownKeys() {
				return [...members.keys()];
			},
			getOwnPropertyDescriptor(_, key) {
				const id = members.get(key);
				return id ? { value: call(id), writable: false, enumerable: true, configurable: true } : undefined;
			},
		});
		spaceProxies.set(name, proxy);
		return proxy;
	}
	const isSpace = (key) => typeof key === "string" && !key.includes("__") && !(key in base) && namespaces().has(key);
	const tools = new Proxy(Object.create(null), {
		get(_, key) {
			if (isSpace(key)) return space(key);
			if (typeof key === "string" && !(key in base) && !recipeIds.includes(key)) {
				if (own.call(aliases, key)) return aliases[key];
				// A server's own name (ops-prod) where its id is ops_prod.
				const plain = key.toLowerCase().replace(/[^a-z0-9]/g, "");
				const named = [...namespaces().keys()].filter((name) => name.toLowerCase().replace(/[^a-z0-9]/g, "") === plain);
				if (named.length === 1) return space(named[0]);
			}
			return typeof key === "string" ? call(key) : base[key];
		},
		has(_, key) {
			return key in base || (typeof key === "string" && recipeIds.includes(key)) || isSpace(key);
		},
		ownKeys() {
			return [...Reflect.ownKeys(base), ...recipeIds];
		},
		getOwnPropertyDescriptor(_, key) {
			if (!(key in base) && !(typeof key === "string" && recipeIds.includes(key))) return undefined;
			return { value: typeof key === "string" ? call(key) : base[key], writable: false, enumerable: true, configurable: true };
		},
	});
	// The value the script returns is serialized after it ends: read its fields now, so they count.
	// Only the first few items of each list: their fields are the list's fields.
	function touch(value, depth) {
		if (value === null || typeof value !== "object" || depth > 8 || count >= ${MAX_PATHS}) return;
		const keys = Array.isArray(value) ? Object.keys(value).slice(0, 3) : Object.keys(value);
		for (const key of keys) touch(value[key], depth + 1);
	}
	function out(value) {
		try {
			touch(value, 0);
		} catch {}
		return value;
	}
	async function flush() {
		if (used.size === 0) return;
		const report = {};
		for (const [tool, paths] of used) report[tool] = [...paths];
		try {
			await ${FIELDS_GLOBAL}(report);
		} catch {}
	}
	return { tools, out, flush, globals };
}`;

export interface Instrumented {
	code: string;
	/** Lines of the agent's script: frames past them are Plugboard's. */
	lines: number;
	/** Characters added before the script on its first line. */
	prefix: number;
}

/**
 * The program to run: the script, plus recipes and field tracking. `input` (from an input_ref) is
 * defined before the script, as before.
 */
export function instrument(code: string, options: { recipes?: readonly RecipeSource[]; input?: { value: unknown } } = {}): Instrumented {
	const recipes = options.recipes ?? [];
	const entries = recipes.map((recipe) => `${recipe.name}: (args) => __pbRecipe_${recipe.name}(args === undefined ? {} : args)`).join(", ");
	const input = options.input ? `const input = ${JSON.stringify(options.input.value) ?? "undefined"}; ` : "";
	const prefix = `const recipes = Object.freeze({ ${entries} }); const __pb = __pbInit(tools, recipes); tools = __pb.tools; const { sleep, setTimeout, clearTimeout, search, call } = __pb.globals; ${input}try { return __pb.out(await (async () => {`;
	const bodies = recipes.map((recipe) => `async function __pbRecipe_${recipe.name}(args) {\n${recipe.code}\n}`).join("\n");
	return { code: `${prefix}${code}\n})()); } finally { await __pb.flush(); }\n${HELPERS}\n${bodies}`, lines: code.split("\n").length, prefix: prefix.length };
}

/**
 * A script's error stack as if it had run unwrapped: frames in Plugboard's added code are dropped,
 * and columns on the first line no longer count the prefix.
 */
export function cleanStack(stack: string, program: Pick<Instrumented, "lines" | "prefix">): string {
	return stack
		.split("\n")
		.flatMap((line) => {
			const frame = /codemode\.js:(\d+):(\d+)/.exec(line);
			if (!frame) return [line];
			const row = Number(frame[1]);
			if (row > program.lines) return [];
			if (row !== 1) return [line];
			return [line.replace(frame[0], `codemode.js:1:${Math.max(1, Number(frame[2]) - program.prefix)}`)];
		})
		.join("\n");
}
