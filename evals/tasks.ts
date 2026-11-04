// Read-only tasks against the user's real servers. `truth` runs once per batch as a Plugboard
// script (fresh data); `check` grades the agent's final answer against it.

export interface Task {
	id: string;
	prompt: string;
	/** Script body for `plug run`: returns what check needs. */
	truth: string;
	check: (answer: string, truth: any) => boolean;
}

const has = (answer: string, ...needles: (string | number)[]) => needles.every((n) => answer.toLowerCase().includes(String(n).toLowerCase()));
/** A number in the answer, allowing thousands separators. */
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const hasNumber = (answer: string, n: number) =>
	new RegExp(`(^|[^\\d.,])${n.toLocaleString("en").replaceAll(",", ",?")}(?![\\d])`).test(answer.replace(/\*\*/g, "")) || (n <= 10 && new RegExp(`\\b${WORDS[n]}\\b`, "i").test(answer));

export const TASKS: Task[] = [
	{
		id: "linear-team-keys",
		prompt: "What are the keys of all the teams in our Linear workspace?",
		truth: `const r = await tools.linear.list_teams({}); return r.teams.map(t => t.key);`,
		check: (a, keys: string[]) => keys.every((k) => new RegExp(`\\b${k}\\b`).test(a)),
	},
	{
		id: "linear-my-started",
		prompt: "How many Linear issues assigned to me are In Progress, and how many are In Review, right now?",
		truth: `const r = await tools.linear.list_issues({ assignee: "me", state: "started", limit: 250, fields: ["id", "status"] });
return r.issues.reduce((a, i) => (a[i.status] = (a[i.status] || 0) + 1, a), {});`,
		check: (a, t: Record<string, number>) => hasNumber(a, t["In Progress"] ?? 0) && hasNumber(a, t["In Review"] ?? 0),
	},
	{
		id: "linear-in-progress-ids",
		prompt: "List the identifiers (like ENG-123) of every Linear issue assigned to me whose status is In Progress.",
		truth: `const r = await tools.linear.list_issues({ assignee: "me", state: "In Progress", limit: 250, fields: ["id"] }); return r.issues.map(i => i.id);`,
		check: (a, ids: string[]) => ids.length > 0 && ids.every((id) => a.includes(id)),
	},
	{
		id: "linear-latest-issue",
		prompt: "Which Linear issue assigned to me was updated most recently? Give its identifier, title, and status.",
		truth: `const r = await tools.linear.list_issues({ assignee: "me", limit: 1, orderBy: "updatedAt", fields: ["id", "status"] }); return r.issues[0];`,
		check: (a, t: { id: string; status: string }) => a.includes(t.id) && has(a, t.status),
	},
	{
		id: "linear-eng-projects-in-progress",
		prompt: "How many Linear projects does the Engineering team have whose status is In Progress? Count all of them, not just the first page.",
		truth: `let n = 0, cursor;
do { const r = await tools.linear.list_projects({ team: "ENG", limit: 50, ...(cursor ? { cursor } : {}) }); n += r.projects.filter(p => (p.status?.name ?? p.status) === "In Progress").length; cursor = r.hasNextPage ? r.cursor : undefined; } while (cursor);
return n;`,
		check: (a, n: number) => hasNumber(a, n),
	},
	{
		id: "supabase-biggest-table",
		prompt: "Which table in our Supabase database's public schema has the most rows, and roughly how many rows does it have?",
		truth: `const r = await tools.supabase.list_tables({ schemas: ["public"] }); const t = r.tables.sort((a, b) => b.rows - a.rows)[0]; return { name: t.name.replace(/^public\\./, ""), rows: t.rows };`,
		check: (a, t: { name: string; rows: number }) => a.includes(t.name) && (/7(\.1)?\s*(m|million)/i.test(a) || hasNumber(a, t.rows) || a.includes(String(Math.round(t.rows / 1e5) / 10))),
	},
	{
		id: "datadog-monitors",
		prompt: "How many Datadog monitors do we have in total, and is any of them alerting right now?",
		truth: `let all = [], start = 0;
for (;;) { const page = await tools.datadog.search_datadog_monitors({ telemetry: { intent: "eval ground truth" }, start_at: start, max_tokens: 50000 }); if (!Array.isArray(page) || page.length === 0) break; all.push(...page); if (page.length < 20) break; start += page.length; }
return { total: all.length, alerting: all.filter(m => m.status === "Alert").length };`,
		check: (a, t: { total: number; alerting: number }) => hasNumber(a, t.total) && (t.alerting === 0 ? /\b(no|none|not|zero|0)\b/i.test(a) : hasNumber(a, t.alerting)),
	},
	{
		id: "linear-eng-statuses",
		prompt: "What workflow statuses can issues in Linear's Engineering team have?",
		truth: `const r = await tools.linear.list_issue_statuses({ team: "ENG" }); return (Array.isArray(r) ? r : r.statuses ?? r.states).map(s => s.name);`,
		check: (a, names: string[]) => names.every((n) => has(a, n)),
	},
	{
		id: "linear-top-label",
		prompt: "Look at the 100 Linear issues assigned to me that were updated most recently. Which label appears on the most of them, and on how many?",
		truth: `const r = await tools.linear.list_issues({ assignee: "me", limit: 100, orderBy: "updatedAt", fields: ["id", "labels"] });
const c = {}; for (const i of r.issues) for (const l of i.labels ?? []) { const n = typeof l === "string" ? l : l.name; c[n] = (c[n] || 0) + 1; }
const [name, count] = Object.entries(c).sort((a, b) => b[1] - a[1])[0]; return { name, count };`,
		check: (a, t: { name: string; count: number }) => has(a, t.name) && hasNumber(a, t.count),
	},
	{
		id: "linear-brand-projects",
		prompt: "List every Linear project in the Engineering team whose name contains the word \"Brand\" (any case). Check all pages.",
		truth: `let out = [], cursor;
do { const r = await tools.linear.list_projects({ team: "ENG", limit: 50, ...(cursor ? { cursor } : {}) }); out.push(...r.projects.filter(p => /brand/i.test(p.name)).map(p => p.name)); cursor = r.hasNextPage ? r.cursor : undefined; } while (cursor);
return out;`,
		check: (a, names: string[]) => names.length > 0 && names.every((n) => a.includes(n)),
	},
	{
		id: "vercel-projects",
		prompt: "What projects do we have on Vercel?",
		truth: `const r = await tools.Vercel.list_projects({}); return r.result.projects.map(p => p.name);`,
		check: (a, names: string[]) => names.every((n) => a.includes(n)),
	},
];
