#!/usr/bin/env bun
/**
 * Writes src/cli/popular-snapshot.json, the popular list that ships with Plugboard, from the MCP Registry.
 * Run it before a release: bun scripts/popular-snapshot.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "plug-snapshot-"));
const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "discover", "--refresh", "--json"], { env: { ...process.env, PLUG_HOME: home, PLUG_CONFIG: join(home, "none.jsonc") }, stdout: "ignore", stderr: "inherit" });
if ((await run.exited) !== 0) process.exit(1);
const { cachedAt, entries } = await Bun.file(join(home, "registry", "popular.json")).json();
await Bun.write(join(import.meta.dir, "../src/cli/popular-snapshot.json"), `${JSON.stringify({ madeAt: new Date(cachedAt).toISOString(), entries }, null, "\t")}\n`);
await rm(home, { recursive: true, force: true });
console.log(`${entries.length} servers`);
