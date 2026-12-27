/**
 * The licenses of everything compiled into plug, as one text: dist/THIRD_PARTY_NOTICES.txt, which releases and the
 * app carry. MIT, ISC, BSD, and Apache-2.0 all ask that their text goes with a copy of the code.
 *
 * It lists every package the daemon depends on, also through others, whether or not the bundler kept all of it.
 * A package without a license file fails the build, unless its text is in licenses/.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
/** Published without its license file; the text is its repository's, at the same version. */
const elsewhere: Record<string, string> = { "@earendil-works/pi-codemode": "licenses/pi-codemode.txt" };

interface Package {
	name: string;
	version: string;
	license: string;
	text: string;
}

function locate(from: string, name: string): string {
	for (let dir = from; ; dir = dirname(dir)) {
		const at = join(dir, "node_modules", name);
		if (existsSync(join(at, "package.json"))) return realpathSync(at);
		if (dirname(dir) === dir) throw new Error(`${name} is not installed (looked from ${from}). Run bun install.`);
	}
}

/** The license files at the top of a package, and those of code it took from others (packages/mcp/LICENSES). */
function texts(dir: string): string[] {
	const top = readdirSync(dir).filter((file) => /^(licen[sc]e|copying|notice)(\.(md|txt))?$/i.test(file)).sort();
	const taken = existsSync(join(dir, "LICENSES")) ? readdirSync(join(dir, "LICENSES")).sort().map((file) => join("LICENSES", file)) : [];
	return [...top, ...taken].map((file) => readFileSync(join(dir, file), "utf8").trim());
}

export function packages(): Package[] {
	const found = new Map<string, Package>();
	const visit = (dir: string): void => {
		const { dependencies = {} } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
		for (const name of Object.keys(dependencies)) {
			const at = locate(dir, name);
			if (found.has(at)) continue;
			const { version, license } = JSON.parse(readFileSync(join(at, "package.json"), "utf8")) as { version: string; license?: string };
			const own = texts(at);
			const text = own.length ? own : elsewhere[name] ? [readFileSync(join(root, elsewhere[name]), "utf8").trim()] : [];
			if (!text.length) throw new Error(`${name}@${version} has no license file. Add its text to daemon/licenses and name it in scripts/notices.ts.`);
			found.set(at, { name, version, license: license ?? "see below", text: text.join("\n\n") });
			visit(at);
		}
	};
	visit(root);
	return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function notices(): string {
	const rule = "=".repeat(80);
	// Many packages share one text, word for word: it is printed once, under all their names.
	const groups = new Map<string, Package[]>();
	for (const one of packages()) groups.set(one.text, [...(groups.get(one.text) ?? []), one]);
	const sections = [...groups].map(([text, list]) => `${rule}\n${list.map((one) => `${one.name} ${one.version} (${one.license})`).join("\n")}\n${rule}\n\n${text}`);
	const file = (path: string): string => readFileSync(join(root, path), "utf8").trim();
	return [
		"Plugboard is MIT licensed. Its plug command contains the software below, each under its own license.",
		...sections,
		`${rule}\nBun ${Bun.version}, the runtime inside plug (https://github.com/oven-sh/bun/tree/bun-v${Bun.version})\n${rule}\n\n${file("licenses/bun.md")}`,
		`${rule}\nJavaScriptCore, inside Bun (https://github.com/oven-sh/WebKit)\n${rule}\n\n${file("licenses/javascriptcore.txt")}`,
	].join("\n\n") + "\n";
}

if (import.meta.main) process.stdout.write(notices());
