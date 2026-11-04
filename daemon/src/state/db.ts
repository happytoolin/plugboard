import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "../paths.ts";

/**
 * state.db: caches and logs only (the tool catalog, era cache, executions). Config and secrets live
 * elsewhere, so deleting this file loses nothing that cannot be rebuilt.
 *
 * WAL mode lets the CLI and the daemon use it at the same time.
 */
export function openStateDb(file = join(stateDir(), "state.db")): Database {
	if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const db = new Database(file, { create: true, strict: true });
	// The timeout first: switching to WAL takes a lock, and another process may hold one.
	db.run("pragma busy_timeout = 5000");
	db.run("pragma journal_mode = wal");
	db.run("pragma foreign_keys = on");
	db.run("create table if not exists schema_versions (module text primary key, version integer not null)");
	return db;
}

/**
 * Each module owns its tables. `steps[i]` moves the module from version i to i + 1; steps already
 * applied are skipped. Never edit a released step: append a new one.
 */
export function migrate(db: Database, module: string, steps: readonly string[]): void {
	const row = db.query<{ version: number }, [string]>("select version from schema_versions where module = ?").get(module);
	const current = row?.version ?? 0;
	if (current >= steps.length) return;
	db.transaction(() => {
		for (let version = current; version < steps.length; version++) db.run(steps[version] as string);
		db.run(
			"insert into schema_versions (module, version) values (?, ?) on conflict(module) do update set version = excluded.version",
			[module, steps.length],
		);
	}).immediate();
}
