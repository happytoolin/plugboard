// What Plugboard's own tools (server plugboard) cost agents to find and read: searches an agent
// makes when asked to change Plugboard, and the describe of each tool. Starts a daemon over a copy of
// the eval-only Plugboard (they exist only in the daemon), and talks to it as an agent would.
//   bun evals/probe-manage.ts [daemon/src dir]
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getEncoding } from "js-tiktoken";
import { McpClient, StdioTransport } from "../packages/mcp/src/index.ts";

const src = process.argv[2] ?? join(import.meta.dir, "..", "daemon", "src");
const enc = getEncoding("o200k_base");
const tok = (s: string) => enc.encode(s).length;
const dir = "/tmp/pb-eval/probe-manage";
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "home"), { recursive: true });
new Database("/tmp/pb-eval/iso/home/state.db", { readonly: true }).exec(`VACUUM INTO '${join(dir, "home", "state.db")}'`);
const config = JSON.parse(readFileSync(join(import.meta.dir, "popular.config.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
writeFileSync(join(dir, "config.jsonc"), JSON.stringify({ ...config, port: 43098 }), { mode: 0o600 });
const env = { ...process.env, PLUG_HOME: join(dir, "home"), PLUG_CONFIG: join(dir, "config.jsonc"), PLUG_KEYCHAIN_SERVICE: "dev.plugboard.eval", PLUG_NO_APP: "1" } as Record<string, string>;
const daemon = Bun.spawn([process.execPath, join(src, "main.ts"), "daemon", "run"], { env, stdout: "ignore", stderr: "ignore" });
await Bun.sleep(2500);

const client = new McpClient({ name: "probe", version: "1" });
await client.connect(new StdioTransport({ command: process.execPath, args: [join(src, "main.ts"), "mcp"], env }));
const text = (r: Awaited<ReturnType<McpClient["callTool"]>>) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
console.log(`instructions: ${tok(client.instructions ?? "")} tok`);

const QUERIES = [
	"plugboard",
	"save a recipe",
	"propose recipe",
	"turn off tool",
	"default argument",
	"hide email addresses in results",
	"block calls to a repository",
	"add an argument to a tool",
	"group tools into a toolkit",
	"note on a tool",
	"view of a tool's result fields",
];
const rows = [];
for (const query of QUERIES) {
	const out = text(await client.callTool("search", { query }));
	const lines = out.split("\n").filter((l) => l.startsWith("- "));
	rows.push({ query, tokens: tok(out), top: lines.slice(0, 2).map((l) => l.slice(2, l.indexOf("("))).join(", "), self: lines.filter((l) => l.startsWith("- plugboard__")).length });
}
console.table(rows);
const ids = ["list_servers", "change_tool", "change_server", "set_tool_settings", "set_toolkit", "propose_note", "propose_recipe", "propose_view", "insights", "recent_runs", "add_server", "set_prompt"].map((n) => `plugboard__${n}`);
const sizes = [];
for (const id of ids) sizes.push({ id, describe: tok(text(await client.callTool("describe", { tools: [id] }))) });
console.table(sizes);
if (process.env.SHOW) console.log(text(await client.callTool("describe", { tools: process.env.SHOW.split(",") })));
await client.close();
daemon.kill();
