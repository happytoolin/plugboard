import Foundation

/// `PLUGBOARD_FIXTURES=demo`: a small, believable setup for screenshots (the README's), in place of
/// the daemon. Real MCP servers by their real endpoints and tool names (GitHub, Datadog, ClickHouse,
/// Linear, Supabase, Sentry, PostHog, Notion); made-up runs, replies, and numbers. Icons come from
/// `PLUGBOARD_DEMO_ICONS=<dir>` (`<server>.img`), docs/screenshots/icons in the repository.
extension Fixtures {
	static func demo() -> Load {
		var load = Load()
		let now = Date().timeIntervalSince1970 * 1000

		// Servers, as the daemon's /api/status lists them.
		let servers: [[String: Any]] = [
			server("github", "https://api.githubcopilot.com/mcp/", tools: 51),
			server("datadog", "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp", tools: 37, readOnly: true),
			server("clickhouse", "https://mcp.clickhouse.cloud/mcp", tools: 18, readOnly: true),
			server("linear", "https://mcp.linear.app/mcp", tools: 42),
			server("supabase", "https://mcp.supabase.com/mcp", tools: 29, readOnly: true),
			server("sentry", "https://mcp.sentry.dev/mcp", tools: 19),
			server("posthog", "https://mcp.posthog.com/mcp", tools: 34),
			server("notion", "https://mcp.notion.com/mcp", tools: 14, status: "auth-expired", message: "The sign-in expired. Sign in again."),
		]
		load.servers = decode(DaemonStatus.self, ["version": "demo", "servers": servers])?.servers ?? []
		load.agents = decode(Lossy<AgentClient>.self, [
			["id": "claude-code", "label": "Claude Code", "present": true, "connected": true],
			["id": "codex", "label": "Codex", "present": true, "connected": true],
			["id": "cursor", "label": "Cursor", "present": true, "connected": true],
			["id": "claude-desktop", "label": "Claude Desktop", "present": true, "connected": false],
		])?.items ?? []

		// Runs, newest first, each with its trace.
		var runs: [[String: Any]] = []
		func add(_ run: DemoRun) {
			runs.append(run.execution(now: now))
			load.traces[run.trace] = decode(Trace.self, run.traceJSON(now: now))
		}
		for run in demoRuns() { add(run) }
		load.runs = decode(Lossy<Execution>.self, runs)?.items ?? []

		// Tools on a few servers' pages.
		load.tools["github"] = decode(Lossy<ToolInfo>.self, [
			tool("github", "list_pull_requests", "List pull requests in a repository.", readOnly: true),
			tool("github", "get_pull_request", "Get details of a pull request.", readOnly: true),
			tool("github", "list_commits", "List commits on a branch.", readOnly: true),
			tool("github", "search_issues", "Search issues and pull requests.", readOnly: true),
			tool("github", "create_issue", "Open a new issue.", readOnly: false),
			tool("github", "merge_pull_request", "Merge a pull request.", readOnly: false, destructive: true, level: "ask"),
			tool("github", "delete_file", "Delete a file from a repository.", readOnly: false, destructive: true, level: "ask"),
		])?.items ?? []
		load.tools["datadog"] = decode(Lossy<ToolInfo>.self, [
			tool("datadog", "search_datadog_logs", "Search logs.", readOnly: true),
			tool("datadog", "analyze_datadog_logs", "Count and group logs with SQL.", readOnly: true),
			tool("datadog", "get_datadog_metric", "Query a metric's timeseries.", readOnly: true),
			tool("datadog", "search_datadog_monitors", "Find monitors.", readOnly: true),
			tool("datadog", "search_datadog_incidents", "Find incidents.", readOnly: true),
		])?.items ?? []

		// The last 24 hours, with what the daemon adds (savings, definitions, calls per tool).
		// Totals for a busy day, in step with the savings and the servers below (the runs listed are a sample).
		var stats = decode(ActivityStats.self, [
			"since": now - 86_400_000, "runs": 212, "failedRuns": 17, "calls": 824, "failedCalls": 22,
			"agents": [["client": "claude-code", "runs": 141], ["client": "codex", "runs": 47], ["client": "cursor", "runs": 24]],
			"hourly": Array(repeating: 9, count: 24),
		] as [String: Any]) ?? ActivityStats(runs: load.runs)
		stats.savings = .init(runs: 212, sentBytes: 14_800_000, readChars: 690_000, keptOut: 14_110_000, caught: 9)
		stats.definitions = .init(tools: 244, chars: 610_000)
		stats.usage = [
			.init(tool: "github__list_pull_requests", calls: 214, failedCalls: 0),
			.init(tool: "datadog__search_datadog_logs", calls: 188, failedCalls: 6),
			.init(tool: "clickhouse__run_select_query", calls: 141, failedCalls: 3),
			.init(tool: "sentry__search_issues", calls: 96, failedCalls: 0),
			.init(tool: "linear__list_issues", calls: 71, failedCalls: 0),
			.init(tool: "supabase__execute_sql", calls: 52, failedCalls: 2),
			.init(tool: "datadog__analyze_datadog_logs", calls: 44, failedCalls: 11),
			.init(tool: "posthog__query-run", calls: 18, failedCalls: 0),
		]
		stats.usedTools = stats.usage.map(\.tool)
		load.stats = stats
		load.insights = decode(Insights.self, [
			"failing": [
				["tool": "datadog__analyze_datadog_logs", "calls": 44, "failed": 11, "errors": [["message": "datadog__analyze_datadog_logs: Burst rate limit exceeded. Please slow down.", "count": 9]]],
			],
			"repeats": [],
			"large": [
				["tool": "github__get_file_contents", "calls": 23, "avgBytes": 61_000, "fieldsRead": [["path": "content"], ["path": "sha"]]],
			],
		])
		load.running = decode(Lossy<LiveRun>.self, [
			["id": "x_live01", "kind": "execute", "client": "claude-code", "startedAt": now - 6_000, "done": 2, "failed": 0, "calls": [["tool": "datadog__search_datadog_logs", "startedAt": now - 1_500]]],
		])?.items ?? []

		// The approval panel's sample request (PLUGBOARD_DEMO_APPROVAL), for its screenshot.
		if ProcessInfo.processInfo.environment["PLUGBOARD_DEMO_APPROVAL"] != nil { load.approvals = [Approval.demo] }

		load.registry = registryPopular

		// Icons from the repository's docs, when asked for.
		if let dir = ProcessInfo.processInfo.environment["PLUGBOARD_DEMO_ICONS"] {
			for name in ["github", "datadog", "clickhouse", "linear", "supabase", "sentry", "posthog", "notion"] {
				if let data = try? Data(contentsOf: URL(filePath: dir).appending(path: "\(name).img")) { load.icons[name] = data }
			}
		}
		return load
	}

	/// What the daemon calls them (`displayName` in daemon/src/brand/names.ts).
	private static let titles = ["github": "GitHub", "datadog": "Datadog", "clickhouse": "ClickHouse", "linear": "Linear", "supabase": "Supabase", "sentry": "Sentry", "posthog": "PostHog", "notion": "Notion", "stripe": "Stripe", "postgres": "Postgres", "figma": "Figma", "render": "Render"]

	static func server(_ name: String, _ url: String, tools: Int, readOnly: Bool = false, status: String = "connected", message: String? = nil) -> [String: Any] {
		[
			"name": name, "title": titles[name] ?? name, "kind": "http", "enabled": true, "readOnly": readOnly, "tools": tools, "status": status,
			"usable": status == "connected", "message": message ?? NSNull(), "url": url, "disabledTools": [],
		]
	}

	private static func tool(_ server: String, _ name: String, _ description: String, readOnly: Bool, destructive: Bool = false, level: String = "allow") -> [String: Any] {
		[
			"id": "\(server)__\(name)", "name": name, "title": NSNull(), "description": description,
			"annotations": ["readOnlyHint": readOnly, "destructiveHint": destructive], "on": true, "offBy": NSNull(),
			"policy": ["level": level, "reason": destructive ? "\(server) marks it as able to delete data" : "allowed"],
			"kind": readOnly ? "read" : destructive ? "delete" : "write", "flags": [],
		]
	}
}

/// One made-up run: its calls with their arguments and replies, and the trace it would leave.
private struct DemoRun {
	struct Call {
		let tool: String
		let args: [String: Any]
		let reply: Any
		let ms: Double
		var error: String?
		var waitedMs: Double?
	}

	let id: String
	let minutesAgo: Double
	var client = "claude-code"
	var kind = "execute"
	let code: String
	let calls: [Call]
	let output: String
	var trace: String { "trace-\(id)" }

	private func json(_ value: Any) -> String {
		guard JSONSerialization.isValidJSONObject(value), let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return "\(value)" }
		return String(decoding: data, as: UTF8.self)
	}

	/// The reply as an MCP result's text, the way traces record it.
	private func replyText(_ call: Call) -> String {
		if let error = call.error { return json([["type": "text", "text": error]]) }
		return json([["type": "text", "text": (call.reply as? String) ?? json(call.reply)]])
	}

	func execution(now: Double) -> [String: Any] {
		let started = now - minutesAgo * 60_000
		let total = calls.reduce(0) { $0 + $1.ms } + 180
		return [
			"id": id, "kind": kind, "client": client, "code": code, "ok": true,
			"calls": calls.map { ["id": $0.tool, "ok": $0.error == nil, "ms": $0.ms, "bytes": Double(replyText($0).utf8.count) * (kind == "call" ? 1 : 9)] as [String: Any] },
			"startedAt": started, "durationMs": total, "outputPreview": output, "outputChars": Double(output.count), "traceId": trace,
		]
	}

	func traceJSON(now: Double) -> [String: Any] {
		let start = (now - minutesAgo * 60_000) * 1000
		var spans: [[String: Any]] = []
		var at = start + 90_000
		let script = "s-\(id)"
		let total = calls.reduce(0) { $0 + $1.ms } * 1000 + 180_000
		if kind == "execute" {
			spans.append(["span_id": script, "name": "codemode execute", "kind": 0, "start_us": start, "end_us": start + total, "duration_us": total, "status_code": 0, "role": "daemon"])
		}
		for (index, call) in calls.enumerated() {
			let duration = call.ms * 1000
			let server = String(call.tool.split(separator: "__").first ?? "")
			let name = String(call.tool.split(separator: "__").last ?? "")
			var attributes: [String: Any] = [
				"gen_ai.tool.call.arguments": json(call.args),
				"gen_ai.tool.call.result": replyText(call),
				"plugboard.tool.result_bytes": Double(replyText(call).utf8.count) * 9,
			]
			if let waited = call.waitedMs { attributes["plugboard.approval.wait_ms"] = waited }
			var span: [String: Any] = [
				"span_id": "c-\(id)-\(index)", "name": "tools/call \(name)", "kind": 2, "server": server,
				"start_us": at, "end_us": at + duration, "duration_us": duration, "status_code": call.error == nil ? 0 : 2, "attributes": attributes,
			]
			if kind == "execute" { span["parent_span_id"] = script }
			if let error = call.error { span["status_message"] = error }
			spans.append(span)
			at += duration + 20_000
		}
		return ["traceId": trace, "spans": spans, "events": []]
	}
}

private func logs(_ count: Int, service: String, message: String) -> [[String: Any]] {
	(0..<count).map { i in
		["timestamp": "2026-11-15T21:\(String(format: "%02d", 40 + i % 19)):0\(i % 10)Z", "service": service, "level": "error", "host": "web-\(i % 6 + 1)", "message": message, "attributes": ["http.status_code": 500, "http.route": "/api/checkout", "trace_id": String(format: "%016x", 0x5eed_0000 + i * 7919)]]
	}
}

/// One of the items, in turn.
private func pick(_ items: [String], _ index: Int) -> String { items[index % items.count] }

private func demoRuns() -> [DemoRun] {
	let checkout = """
	// Why are checkouts failing since the last deploy?
	const [errors, issues, commits] = await Promise.all([
	  tools.datadog.search_datadog_logs({ query: "service:checkout status:error", from: "now-1h", limit: 200 }),
	  tools.sentry.search_issues({ organizationSlug: "acme", query: "is:unresolved checkout", sort: "freq" }),
	  tools.github.list_commits({ owner: "acme", repo: "storefront", sha: "main", perPage: 10 }),
	]);
	const pr = await tools.github.get_pull_request({ owner: "acme", repo: "storefront", pullNumber: 482 });
	const issue = await tools.linear.save_issue({
	  team: "ENG",
	  title: "Checkout 500s after #482 (TaxRate is undefined)",
	  description: `${errors.length} errors in the last hour. Started with ${pr.title}.`,
	});
	return { errors: errors.length, topIssue: issues[0].title, suspect: pr.title, linear: issue.identifier };
	"""
	var runs: [DemoRun] = []
	runs.append(DemoRun(id: "x_demo_checkout", minutesAgo: 3, code: checkout, calls: [
		.init(tool: "datadog__search_datadog_logs", args: ["query": "service:checkout status:error", "from": "now-1h", "limit": 200], reply: logs(40, service: "checkout", message: "TypeError: Cannot read properties of undefined (reading 'rate') at computeTax (tax.ts:88)"), ms: 1_840),
		.init(tool: "sentry__search_issues", args: ["organizationSlug": "acme", "query": "is:unresolved checkout", "sort": "freq"], reply: [["shortId": "STOREFRONT-3K1", "title": "TypeError: Cannot read properties of undefined (reading 'rate')", "count": 1_284, "userCount": 611, "firstSeen": "2026-11-15T20:41:12Z"], ["shortId": "STOREFRONT-3J8", "title": "Stripe card_declined surfaced as 500", "count": 37, "userCount": 30]], ms: 960),
		.init(tool: "github__list_commits", args: ["owner": "acme", "repo": "storefront", "sha": "main", "perPage": 10], reply: (0..<10).map { (n: Int) -> [String: Any] in ["sha": String(format: "%07x", 0xa1b2c3 + n * 4099), "message": pick(["Move tax rates to region config (#482)", "Bump stripe-node to 17.4", "Cache product images at the edge", "Fix typo in cart copy"], n), "author": pick(["mira", "devon", "sam", "lee"], n)] }, ms: 610),
		.init(tool: "github__get_pull_request", args: ["owner": "acme", "repo": "storefront", "pullNumber": 482], reply: ["number": 482, "title": "Move tax rates to region config", "merged_at": "2026-11-15T20:38:55Z", "user": "mira", "changed_files": 14, "additions": 312, "deletions": 188], ms: 430),
		.init(tool: "linear__save_issue", args: ["team": "ENG", "title": "Checkout 500s after #482 (TaxRate is undefined)", "description": "40 errors in the last hour. Started with Move tax rates to region config."], reply: ["message": "Created ENG-1287", "identifier": "ENG-1287", "url": "https://linear.app/acme/issue/ENG-1287"], ms: 720, waitedMs: 4_000),
	], output: "{\n  \"errors\": 40,\n  \"topIssue\": \"TypeError: Cannot read properties of undefined (reading 'rate')\",\n  \"suspect\": \"Move tax rates to region config\",\n  \"linear\": \"ENG-1287\"\n}"))
	runs.append(DemoRun(id: "x_demo_revenue", minutesAgo: 14, client: "codex", code: "const days = await tools.clickhouse.run_select_query({ query: \"SELECT toDate(ts) AS day, sum(amount) AS revenue FROM orders WHERE ts > now() - INTERVAL 7 DAY GROUP BY day ORDER BY day\" });\nreturn days;", calls: [
		.init(tool: "clickhouse__run_select_query", args: ["query": "SELECT toDate(ts) AS day, sum(amount) AS revenue FROM orders WHERE ts > now() - INTERVAL 7 DAY GROUP BY day ORDER BY day"], reply: ["columns": ["day", "revenue"], "rows": (0..<7).map { (n: Int) -> [Any] in ["2026-11-\(9 + n)", 48_200 + n * 1_310] }], ms: 1_120),
	], output: "[{\"day\":\"2026-11-09\",\"revenue\":48200}, … 7 rows]"))
	runs.append(DemoRun(id: "x_demo_triage", minutesAgo: 26, client: "cursor", code: "const open = await tools.linear.list_issues({ team: \"ENG\", state: \"Todo\", label: \"bug\" });\nconst linked = await tools.github.search_issues({ query: \"repo:acme/storefront is:pr is:open\" });\nreturn open.map((i) => ({ id: i.identifier, title: i.title, pr: linked.find((p) => p.title.includes(i.identifier))?.number }));", calls: [
		.init(tool: "linear__list_issues", args: ["team": "ENG", "state": "Todo", "label": "bug"], reply: (0..<12).map { (n: Int) -> [String: Any] in ["identifier": "ENG-\(1250 + n)", "title": pick(["Cart badge shows stale count", "Coupon field accepts spaces", "Slow search on mobile"], n)] }, ms: 540),
		.init(tool: "github__search_issues", args: ["query": "repo:acme/storefront is:pr is:open"], reply: ["total_count": 9, "items": (0..<9).map { (n: Int) -> [String: Any] in ["number": 470 + n, "title": "ENG-\(1250 + n): fix"] }], ms: 690),
	], output: "[{\"id\":\"ENG-1250\",\"title\":\"Cart badge shows stale count\",\"pr\":470}, … 12 items]"))
	runs.append(DemoRun(id: "x_demo_rate", minutesAgo: 41, code: "return await tools.datadog.analyze_datadog_logs({ sql: \"SELECT service, count(*) FROM logs WHERE status = 'error' GROUP BY service\", from: \"now-24h\" });", calls: [
		.init(tool: "datadog__analyze_datadog_logs", args: ["sql": "SELECT service, count(*) FROM logs WHERE status = 'error' GROUP BY service", "from": "now-24h"], reply: "", ms: 2_310, error: "Burst rate limit exceeded. Please slow down."),
	], output: "Error: datadog__analyze_datadog_logs: Burst rate limit exceeded. Please slow down."))
	runs.append(DemoRun(id: "c_demo_sql", minutesAgo: 55, kind: "call", code: "supabase__execute_sql({\"query\":\"select count(*) from auth.users where created_at > now() - interval '1 day'\"})", calls: [
		.init(tool: "supabase__execute_sql", args: ["query": "select count(*) from auth.users where created_at > now() - interval '1 day'"], reply: [["count": 214]], ms: 380),
	], output: "[{\"count\":214}]"))
	for i in 0..<5 {
	runs.append(DemoRun(id: "x_demo_funnel\(i)", minutesAgo: 70 + Double(i) * 3, code: "return await tools.clickhouse.run_select_query({ query: \"SELECT step, uniq(user_id) FROM funnel_events WHERE day = today() - \(i) GROUP BY step\" });", calls: [
		.init(tool: "clickhouse__run_select_query", args: ["query": "SELECT step, uniq(user_id) FROM funnel_events WHERE day = today() - \(i) GROUP BY step"], reply: ["rows": [["view", 9_120 - i * 300], ["cart", 2_340 - i * 90], ["paid", 811 - i * 40]]], ms: 640 + Double(i) * 70),
		], output: "[[\"view\",\(9_120 - i * 300)],[\"cart\",\(2_340 - i * 90)],[\"paid\",\(811 - i * 40)]]"))
	}
	runs.append(DemoRun(id: "x_demo_sentry", minutesAgo: 110, code: "const issue = await tools.sentry.get_issue_details({ organizationSlug: \"acme\", issueId: \"STOREFRONT-3J8\" });\nreturn { title: issue.title, users: issue.userCount };", calls: [
		.init(tool: "sentry__get_issue_details", args: ["organizationSlug": "acme", "issueId": "STOREFRONT-3J8"], reply: ["title": "Stripe card_declined surfaced as 500", "userCount": 30, "stacktrace": String(repeating: "at handlePayment (payments.ts:41)\n", count: 120)], ms: 820),
	], output: "{\"title\":\"Stripe card_declined surfaced as 500\",\"users\":30}"))
	runs.append(DemoRun(id: "x_demo_prs", minutesAgo: 150, client: "codex", code: "return (await tools.github.list_pull_requests({ owner: \"acme\", repo: \"storefront\", state: \"open\" })).map((p) => p.title);", calls: [
		.init(tool: "github__list_pull_requests", args: ["owner": "acme", "repo": "storefront", "state": "open"], reply: (0..<9).map { (n: Int) -> [String: Any] in ["number": 470 + n, "title": "ENG-\(1250 + n): fix", "body": String(repeating: "Details. ", count: 200)] }, ms: 780),
	], output: "[\"ENG-1250: fix\", … 9 titles]"))
	runs.append(DemoRun(id: "x_demo_events", minutesAgo: 190, code: "return await tools.posthog[\"query-run\"]({ query: { kind: \"TrendsQuery\", series: [{ event: \"checkout_completed\" }], dateRange: { date_from: \"-7d\" } } });", calls: [
		.init(tool: "posthog__query-run", args: ["query": ["kind": "TrendsQuery", "series": [["event": "checkout_completed"]], "dateRange": ["date_from": "-7d"]]], reply: ["results": [["label": "checkout_completed", "data": [812, 790, 845, 901, 877, 640, 402]]]], ms: 1_430),
	], output: "{\"label\":\"checkout_completed\",\"data\":[812,790,845,901,877,640,402]}"))
	return runs
}
