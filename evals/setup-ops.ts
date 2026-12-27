// Builds one eval-only Plugboard per variant for tasks-ops.ts, each with its own state: what one variant's
// calls teach Plugboard about result types must not reach another. Every tool is called once, as in a
// Plugboard that has been in use. Then:
//   bun evals/run.ts --taskset ops --variant base=SRC@DIR/base --variant unwrap=SRC@DIR/unwrap#unwrap
//
//   bun evals/setup-ops.ts [--crm] DIR name[#experiment,…] …     (--crm: the Postgres of tasks-sql.ts instead)
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const crm = process.argv.includes("--crm");
const [root, ...variants] = process.argv.slice(2).filter((arg) => arg !== "--crm") as [string, ...string[]];
const main = join(import.meta.dir, "..", "daemon", "src", "main.ts");
const fixture = join(import.meta.dir, "fixtures", crm ? "crm-server.ts" : "ops-server.ts");
const WARM = `const t = tools.ops_prod;
await t.execute_sql({ query: "select * from customers limit 3" });
await t.list_deployments({ project: "admin", limit: "3" });
await t.search_logs({ service: "search", limit: 3 });
const job = await t.start_export({ table: "customers" });
await t.get_export({ job_id: job.job_id });
return "warm";`;

for (const variant of variants) {
	const [name, tried = ""] = variant.split("#") as [string, string | undefined];
	const dir = join(root, name);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(join(dir, "home"), { recursive: true });
	writeFileSync(join(dir, "home", "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "eval", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	const env = { ...process.env, PLUG_HOME: join(dir, "home"), PLUG_CONFIG: join(dir, "config.jsonc"), PLUG_NO_DAEMON: "1", PLUG_CODEMODE_TRY: tried };
	const plug = (args: string[], stdin?: string) => {
		const r = Bun.spawnSync([process.execPath, main, ...args], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin) });
		if (r.exitCode !== 0) throw new Error(`plug ${args[0]}: ${r.stdout}${r.stderr}`);
		return r.stdout.toString();
	};
	if (crm) {
		plug(["add", "crm-db", "--note", "Our production database, read-only.", "--", process.execPath, fixture]);
		plug(["run", "-"], `return await tools.crm_db.execute_sql({ query: "select 1 as n" });`);
	} else {
		plug(["add", "ops-prod", "--note", "The shop's database, deployments, logs, and exports.", "--", process.execPath, fixture]);
		plug(["run", "-"], WARM);
	}
	console.log(`${name}: ready in ${dir}`);
}
