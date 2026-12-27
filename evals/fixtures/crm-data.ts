// Made-up data for crm-server.ts and tasks-sql.ts: a schema whose names are easy to guess wrong, as real ones are
// (organization_id is org_id here, users are members, a status is a state). The same on every run.
let state = 77_003;
const next = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
const day = (from: number, days: number) => new Date(Date.UTC(2026, 8, from) + Math.floor(next() * days * 86_400) * 1000).toISOString();

export const org = ["Alder", "Birch", "Cedar", "Dune", "Ember", "Fjord", "Grove", "Harbor", "Iris", "Juniper", "Kelp", "Lumen"].map((name, i) => ({ id: i + 1, name, tier: pick(["free", "pro", "pro", "enterprise"]), created_at: day(1, 20) }));
export const member = Array.from({ length: 90 }, (_, i) => ({ id: i + 1, org_id: pick(org).id, email: `user${i + 1}@example.com`, role: pick(["admin", "editor", "viewer"]), joined_at: day(1, 60) }));
export const workspace = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, owner_id: pick(member).id, slug: `space-${i + 1}`, repo_full_name: `acme/repo-${i + 1}`, ready: next() < 0.8, created_at: day(1, 60) }));
export const workflow_run = Array.from({ length: 700 }, (_, i) => {
	const started_at = day(20, 60);
	const outcome = pick(["succeeded", "succeeded", "succeeded", "errored", "stopped"]);
	return { id: i + 1, workspace_id: pick(workspace).id, outcome, credits_used: 1 + Math.floor(next() * 40), started_at, ended_at: new Date(Date.parse(started_at) + (30 + Math.floor(next() * 900)) * 1000).toISOString() };
});
// One workspace fails clearly more than any other: a question about it has one answer.
for (let i = 0; i < 4; i++) workflow_run.push({ id: 701 + i, workspace_id: 34, outcome: "errored", credits_used: 5, started_at: "2026-10-10T08:00:00.000Z", ended_at: "2026-10-10T08:05:00.000Z" });

export const invoice = Array.from({ length: 160 }, (_, i) => ({ id: i + 1, org_id: pick(org).id, total_cents: 2_000 + Math.floor(next() * 300_000), state: pick(["paid", "paid", "paid", "open", "void"]), issued_on: day(1, 90).slice(0, 10) }));

export const TABLES = { org, member, workspace, workflow_run, invoice };
export const DDL = `
create table org (id int primary key, name text, tier text, created_at timestamptz);
create table member (id int primary key, org_id int references org, email text, role text, joined_at timestamptz);
create table workspace (id int primary key, owner_id int references member, slug text, repo_full_name text, ready boolean, created_at timestamptz);
create table workflow_run (id int primary key, workspace_id int references workspace, outcome text, credits_used int, started_at timestamptz, ended_at timestamptz);
create table invoice (id int primary key, org_id int references org, total_cents int, state text, issued_on date);
`;
