// Questions for a SQL database whose names the agent has to guess or look up (evals/fixtures/crm-server.ts). The
// prompts name tables as a colleague would, sometimes by the wrong name, and never the columns.
import { invoice, member, org, workflow_run as runs, workspace } from "./fixtures/crm-data.ts";
import type { Task } from "./tasks.ts";

const plain = (answer: string) => answer.replace(/[*`$]/g, "");
const number = (answer: string, n: number) => new RegExp(`(^|[^\\d.,])${n.toLocaleString("en").replaceAll(",", ",?")}(?!\\d|,\\d)`).test(plain(answer));
const tally = <T>(items: T[], key: (item: T) => string | number, by: (item: T) => number = () => 1) => {
	const sums = new Map<string | number, number>();
	for (const item of items) sums.set(key(item), (sums.get(key(item)) ?? 0) + by(item));
	return [...sums].sort((a, b) => b[1] - a[1]);
};
const nameOf = (id: unknown) => (org.find((o) => o.id === id) as { name: string }).name;
const ownerOrg = (workspaceId: number) => (member.find((m) => m.id === (workspace.find((w) => w.id === workspaceId) as { owner_id: number }).owner_id) as { org_id: number }).org_id;

const plans = tally(org, (o) => o.tier);
const paid = tally(invoice.filter((i) => i.state === "paid"), (i) => i.org_id, (i) => i.total_cents).slice(0, 3);
const outcomes = tally(runs, (r) => r.outcome);
const failing = tally(runs.filter((r) => r.outcome === "errored"), (r) => r.workspace_id)[0] as [number, number];
const users = tally(member, (m) => m.org_id)[0] as [number, number];
const credits = tally(runs, (r) => ownerOrg(r.workspace_id), (r) => r.credits_used)[0] as [number, number];

export const TASKS: Task[] = [
	{ id: "orgs-per-plan", prompt: "In our database's org table, how many organizations are on each plan?", truth: "", check: (a) => plans.every(([plan, n]) => a.toLowerCase().includes(String(plan)) && number(a, n)) },
	{ id: "top-paying-orgs", prompt: "Which three organizations have paid us the most, by their paid invoices? Names and dollar totals. (Tables org and invoice in the database.)", truth: "", check: (a) => paid.every(([id, cents]) => a.includes(nameOf(id)) && number(a.replace(/\.\d\d\b/g, ""), Math.floor(cents / 100))) },
	{ id: "runs-by-status", prompt: "Give me the number of workflow runs by status, from the workflow_run table in our database.", truth: "", check: (a) => outcomes.every(([outcome, n]) => a.toLowerCase().includes(String(outcome)) && number(a, n)) },
	{ id: "worst-workspace", prompt: "Which workspace has the most runs that ended in an error, how many, and which organization does it belong to? (Tables workspace and workflow_run in our database.)", truth: "", check: (a) => a.includes(`space-${failing[0]}`) || new RegExp(`\\b${failing[0]}\\b`).test(a) ? number(a, failing[1]) && a.includes(nameOf(ownerOrg(failing[0]))) : false },
	{ id: "users-per-org", prompt: "Using the users table in our database: which organization has the most users, and how many?", truth: "", check: (a) => a.includes(nameOf(users[0])) && number(a, users[1]) },
	{ id: "credits-per-org", prompt: "Which organization used the most credits across its workflow runs, and how many credits? It's all in our database.", truth: "", check: (a) => a.includes(nameOf(credits[0])) && number(a, credits[1]) },
];
