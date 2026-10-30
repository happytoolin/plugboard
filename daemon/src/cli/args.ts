/**
 * Minimal argv parsing: positionals, `--flag value`, `--flag=value`, boolean flags, repeatable flags,
 * and `--` (everything after it is positional, for `plug add name -- npx -y server`).
 */
export interface ParsedArgs {
	positionals: string[];
	/** Positionals after `--`. */
	rest: string[];
	flags: Map<string, string[]>;
	booleans: Set<string>;
}

export interface ArgSpec {
	/** Flags that take a value. Others are booleans. */
	values?: readonly string[];
	/** Short aliases, e.g. `{ q: "query" }`. */
	aliases?: Readonly<Record<string, string>>;
}

export class UsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageError";
	}
}

export function parseArgs(argv: readonly string[], spec: ArgSpec = {}): ParsedArgs {
	const values = new Set(spec.values ?? []);
	const result: ParsedArgs = { positionals: [], rest: [], flags: new Map(), booleans: new Set() };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] as string;
		if (arg === "--") {
			result.rest = argv.slice(i + 1);
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			result.positionals.push(arg);
			continue;
		}
		const body = arg.replace(/^--?/, "");
		const eq = body.indexOf("=");
		const rawName = eq >= 0 ? body.slice(0, eq) : body;
		const name = spec.aliases?.[rawName] ?? rawName;
		if (!values.has(name)) {
			if (eq >= 0) throw new UsageError(`--${name} does not take a value`);
			result.booleans.add(name);
			continue;
		}
		const value = eq >= 0 ? body.slice(eq + 1) : argv[++i];
		if (value === undefined) throw new UsageError(`--${name} needs a value`);
		result.flags.set(name, [...(result.flags.get(name) ?? []), value]);
	}
	return result;
}

export function flag(args: ParsedArgs, name: string): string | undefined {
	return args.flags.get(name)?.at(-1);
}

/** `KEY=VALUE` pairs from a repeatable flag such as `--header` or `--env`. */
export function pairs(args: ParsedArgs, name: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const pair of args.flags.get(name) ?? []) {
		const eq = pair.indexOf("=");
		const colon = pair.indexOf(":");
		// Accept `Name: value` for headers too, as copied from docs.
		const at = eq > 0 ? eq : name === "header" && colon > 0 ? colon : -1;
		if (at <= 0) throw new UsageError(`--${name} expects KEY=VALUE, got "${pair}"`);
		out[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
	}
	return out;
}
