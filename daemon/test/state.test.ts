import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "plug-state-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("state databases", () => {
	it("open and migrate from several processes at once (a daemon starting while the CLI runs)", async () => {
		const file = join(dir, "shared.db");
		const db = join(import.meta.dir, "..", "src", "state", "db.ts");
		const script = `
			const { openStateDb, migrate } = await import(${JSON.stringify(db)});
			const db = openStateDb(${JSON.stringify(file)});
			migrate(db, "test", ["create table a (x integer)", "create table b (y integer)", "insert into a values (1)"]);
			db.close();`;
		const runs = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }));
		const codes = await Promise.all(runs.map(async (run) => ({ code: await run.exited, err: await new Response(run.stderr).text() })));
		expect(codes.filter((c) => c.code !== 0).map((c) => c.err.slice(0, 300))).toEqual([]);
		const { Database } = await import("bun:sqlite");
		const check = new Database(file, { readonly: true });
		// Each step ran once.
		expect(check.query("select count(*) as n from a").get()).toEqual({ n: 1 });
		check.close();
	}, 30_000);
});
