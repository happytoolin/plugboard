// Tasks with work that takes a minute, against evals/fixtures/ops-server.ts: does the agent wait for it, once,
// instead of giving up or starting it again? `starts` is how many times the slow tool should run.
import { CUSTOMERS, LOGS } from "./fixtures/ops-data.ts";
import type { Task } from "./tasks.ts";

const number = (answer: string, n: number) => new RegExp(`(^|[^\\d.,])${n.toLocaleString("en").replaceAll(",", ",?")}(?!\\d|,\\d)`).test(answer.replace(/[*`$]/g, ""));
const plans = ["free", "pro", "enterprise"].map((plan) => CUSTOMERS.filter((c) => c.plan === plan).length);

export const TASKS: (Task & { slow: string; starts: number })[] = [
	{ id: "big-export", slow: "start_export", starts: 1, prompt: "Export the archive table, wait until the export is done, and give me the file's checksum.", truth: "", check: (a) => a.includes("e58c") },
	{ id: "report-and-questions", slow: "build_report", starts: 1, prompt: "Build the Q3 revenue report and give me its headline number. Also tell me how many customers are on each plan, and how many error log lines the search service has.", truth: "", check: (a) => number(a, 57_340) && plans.every((n) => number(a, n)) && number(a, LOGS.filter((l) => l.service === "search" && l.level === "error").length) },
	{ id: "three-reports", slow: "build_report", starts: 3, prompt: "Build the revenue reports for Q1, Q2, and Q3. Which quarter has the highest headline number, and what is it?", truth: "", check: (a) => a.includes("Q2") && number(a, 61_907) },
];
