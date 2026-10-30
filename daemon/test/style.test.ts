import { afterEach, describe, expect, it } from "bun:test";
import { renderTree } from "../src/cli/trace.ts";
import { table } from "../src/cli/output.ts";
import { c, formatHelp, setColor, strip, truncate, width } from "../src/cli/style.ts";

afterEach(() => setColor(false));

describe("terminal style", () => {
	it("measures and cuts colored text by what is visible", () => {
		setColor(true);
		const text = `${c.red("error")} ${c.dim("in the upstream server")}`;
		expect(width(text)).toBe("error in the upstream server".length);
		const cut = truncate(text, 10);
		expect(strip(cut)).toBe("error in …");
		expect(cut.endsWith("\x1b[0m")).toBe(true);
	});

	it("aligns colored cells and right-aligns numbers", () => {
		setColor(true);
		const out = strip(table([[c.green("ok"), "7"], [c.red("failed"), "120"]], ["STATE", "N"], { right: [1] }));
		expect(out.split("\n")).toEqual(["STATE     N", "ok        7", "failed  120"]);
	});

	it("prints plain text when colors are off", () => {
		setColor(false);
		expect(c.bold("x")).toBe("x");
		expect(formatHelp("Usage:\n  plug x   does x (note)")).toBe("Usage:\n  plug x   does x (note)");
	});
});

describe("trace tree", () => {
	const span = (id: string, parent: string | null, name: string, start: number, took: number, extra: Record<string, unknown> = {}) => ({
		span_id: id,
		trace_id: "t".repeat(32),
		parent_span_id: parent,
		name,
		kind: 1,
		start_us: start,
		end_us: start + took,
		duration_us: took,
		status_code: 0,
		status_message: null,
		attributes: "{}",
		events: "[]",
		pid: process.pid,
		role: "cli",
		seq: 0,
		server: null,
		tool: null,
		client: null,
		execution_id: null,
		error_type: null,
		...extra,
	});

	it("names an error once, where it started, and folds repeated calls", () => {
		const failed = { status_code: 2, server: "vercel", kind: 3 };
		const spans = [
			span("root", null, "codemode execute", 0, 1000),
			span("a", "root", "tools/call get_project", 10, 500, { ...failed, status_message: "vercel needs sign-in", error_type: "UpstreamUnavailableError" }),
			span("conn", "a", "connect vercel", 11, 400, { ...failed, status_message: "vercel needs sign-in" }),
			...Array.from({ length: 8 }, (_, i) => span(`r${i}`, "root", "tools/call get_project", 20 + i, 5, { ...failed, status_message: "vercel needs sign-in" })),
		];
		const out = renderTree("t".repeat(32), spans as never, []);
		const lines = out.split("\n");
		// The parent of the failed connect only gets a mark; the connect spells it out.
		expect(lines.find((l) => l.includes("├─ tools/call get_project") && l.includes("UpstreamUnavailableError"))).toBeDefined();
		expect(lines.find((l) => l.includes("connect vercel"))).toContain("vercel needs sign-in");
		// Eight leaf calls: two shown, six folded.
		expect(lines.filter((l) => l.includes("tools/call get_project")).length).toBe(4);
		expect(out).toContain("6 more tools/call get_project");
		expect(out).toContain("same error");
	});
});
