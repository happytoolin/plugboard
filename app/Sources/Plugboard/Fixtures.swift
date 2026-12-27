import AppKit

/// Development aid. `PLUGBOARD_FIXTURES=demo` shows a small, believable setup (FixturesDemo.swift).
/// `PLUGBOARD_FIXTURES=stress` fills the window with made-up data at a scale and
/// strangeness real setups rarely reach, instead of talking to the daemon: hundreds of servers with
/// odd names, a server with thousands of tools, runs with huge scripts and thousands of calls, and
/// traces that are huge, deep, or broken. The data goes through the app's own decoding, as JSON.
/// With `PLUGBOARD_SNAPSHOT=<dir>` and `PLUGBOARD_BENCH=1`, each page is timed and saved, and memory is
/// reported. `PLUGBOARD_BENCH_FOCUS=<page>` then visits one page again and again
/// (`PLUGBOARD_BENCH_VISITS`, 30 by default) to find leaks; `PLUGBOARD_BENCH_HOLD=1` keeps the app open
/// a minute after, for heap or leaks. `PLUGBOARD_EXPAND=1|2|3` opens the first run, its first step,
/// or its code.
enum Fixtures {
	/// Everything a stress run puts in the store.
	struct Load {
		var servers: [Server] = []
		var runs: [Execution] = []
		var tools: [String: [ToolInfo]] = [:]
		var traces: [String: Trace] = [:]
		var approvals: [Approval] = []
		var questions: [Question] = []
		var registry: [DiscoverEntry] = []
		var agents: [AgentClient] = []
		var reviews: [String: ServerReview] = [:]
		var icons: [String: Data] = [:]
		/// What the daemon would add: the last day's totals, its insights, and runs in progress.
		var stats: ActivityStats?
		var insights: Insights?
		var running: [LiveRun] = []
		// The states a screen can be in besides its data (Gallery).
		var daemon = Store.DaemonState.online(version: "0.1.0")
		var loadingStats = false
		var toolsErrors: [String: String] = [:]
		var traceErrors: [String: String] = [:]
		var agentsError: PlugFailure?
		var plugInstalled = true
		var carriesPlug = true
		var installingPlug = false
		var startingDaemon = false
		var loadingSearch = false
		var busyAgents: Set<String> = []
		var signingIn: Set<String> = []
		var registryMissing = false
		var registryErrors: [String: String] = [:]
		var registryLoading: Set<String> = []
		var query = ""
		var searches: [String: [DiscoverEntry]] = [:]
		var skills: [String: [SkillInfo]] = [:]
		var eventTypes: [EventTypeInfo] = []
		var eventSubscriptions: [EventSubscriptionInfo] = []
		var learned: [LearnedRule] = []
		var grants: [Grant] = []
		var agentChanges: String? = "open"
		var filter: ActivityFilter?
		var sheet: AppSheet?
		var problem: Problem?
		/// Requests wait without the panel showing.
		var waitingQuietly = false
	}

	static var requested: Bool { ProcessInfo.processInfo.environment["PLUGBOARD_FIXTURES"] != nil || Gallery.requested }

	/// Names a hand-edited config or a strange server could bring.
	static let weird: [String] = [
		"stress", "日本語のサーバー", "مرحبا-بالعالم", "émoji-🔥-🧪-server", "Z̷̛̫a̴̠l̸̝g̵̖o̷-text", "zero\u{200B}width\u{200D}joiner",
		"a b c", "slash/name", "dot..dot", "-starts-with-dash", "%2F-escaped", String(repeating: "very-long-name-", count: 12),
		"x", "tab\tname", "new\nline", "quote\"and'apostrophe", "<script>alert(1)</script>", "🏳️‍🌈👨‍👩‍👧‍👦", "\u{202E}reversed-text", "plus+sign&amp",
	]

	static func stress() -> Load {
		var load = Load()
		let now = Date().timeIntervalSince1970 * 1000

		// Servers: 400, odd names first, every status, notes from empty to huge, and two broken records.
		var servers: [[String: Any]] = []
		let statuses = ["ok", "needs-auth", "error", "sleeping", "auth-expired", "connecting", "something-new"]
		for i in 0..<400 {
			let name = i < weird.count ? weird[i] : "server-\(i)"
			let notes = ["", "Personal workspace", "Line one\nline two\nline three", String(repeating: "A very long note. ", count: 300), "🔥 émoji ✨ note"]
			servers.append([
				"name": name,
				"kind": i % 3 == 0 ? "stdio" : "http",
				"enabled": i % 9 != 0,
				"readOnly": i % 5 == 0,
				"note": notes[i % notes.count],
				"tools": [0, 1, 238, 5000, 1_000_000][i % 5],
				"status": statuses[i % statuses.count],
				"usable": i % 4 != 1,
				"message": i % 4 == 1 ? "Sign in again. " + String(repeating: "Because of a long reason. ", count: (i % 3) * 40) : NSNull(),
				"url": i % 3 == 0 ? NSNull() : "https://mcp.example.com/\(i)?q=\(String(repeating: "x", count: 400))",
				"command": i % 3 == 0 ? "npx -y @example/server-\(i) --flag \(String(repeating: "arg ", count: 100))" : NSNull(),
				"disabledTools": i % 6 == 0 ? ["\(name)__a", "\(name)__*"] : [],
			])
		}
		servers.append(["name": "broken-kind", "kind": 42, "enabled": "yes"])
		servers.append(["nothing": true])
		load.servers = decode(DaemonStatus.self, ["version": "fixtures", "servers": servers])?.servers ?? []

		// Tools: 5,000 on "stress", with long and empty descriptions, repeated flags, a repeated id,
		// and a broken record.
		var tools: [[String: Any]] = []
		for i in 0..<5000 {
			let description = i % 97 == 0 ? String(repeating: "This tool does a great many things. ", count: 400) : i % 7 == 0 ? "" : "Tool number \(i), which does one thing \(weird[i % weird.count])."
			tools.append([
				"id": "stress__tool_\(i)",
				"name": i % 250 == 0 ? "tool_\(i)_\(String(repeating: "long", count: 40))" : "tool_\(i)",
				"title": i % 3 == 0 ? NSNull() : "Tool \(i) \(weird[i % weird.count])",
				"description": description,
				"annotations": ["readOnlyHint": i % 2 == 0, "destructiveHint": i % 9 == 0],
				"on": i % 11 != 0,
				"offBy": i % 11 == 0 ? "stress__tool_*" : NSNull(),
				"policy": ["level": ["allow", "ask", "deny"][i % 3], "reason": "because"],
				"kind": "read",
				"flags": i % 13 == 0 ? [["type": "anything", "text": "x"], ["type": "anything", "text": "x"], ["type": "secrets", "text": "y"]] : [],
			])
		}
		tools.append(tools[10])
		tools.append(["id": 7])
		load.tools["stress"] = decode(Lossy<ToolInfo>.self, tools)?.items ?? []
		load.reviews["stress"] = decode(ServerReview.self, ["total": 5000, "summary": String(repeating: "Many tools can do anything. ", count: 20), "suggestions": (0..<500).map { ["id": "s\($0)", "text": "Ask before tool_\($0) runs. " + String(repeating: "It runs any code. ", count: $0 % 5 * 10)] }])

		// Runs: 50, with a 2 MB script, 20,000 calls, broken numbers, a repeated id, and broken records.
		let firstLine = "const result = " + String(repeating: "await tools.stress__tool_1({ a: 1 }) + ", count: 2500) + "0;"
		let hugeScript = firstLine + "\n" + (0..<20_000).map { "await tools.stress__tool_\($0 % 300)({ i: \($0) });" }.joined(separator: "\n")
		var runs: [[String: Any]] = []
		for i in 0..<50 {
			let callCount = i == 0 ? 20_000 : i % 10 * 7
			let calls: [[String: Any]] = (0..<callCount).map { ["id": "stress__tool_\($0 % 300)", "ok": $0 % 17 != 0, "ms": Double($0 % 900)] }
			runs.append([
				"id": "run-\(i)",
				"kind": i % 4 == 0 ? "call" : "execute",
				"client": ["claude-code", "codex", "cursor", "日本語クライアント", String(repeating: "client", count: 30)][i % 5],
				"code": i == 0 ? hugeScript : i == 1 ? "" : i == 2 ? "\n\n   \n" : "// @options {}\nconst x = await tools.stress__tool_\(i)({ q: \"\(weird[i % weird.count])\" });",
				"ok": i % 6 != 0,
				"error": i % 6 == 0 ? "TypeError: " + String(repeating: "something went wrong deep inside ", count: i == 6 ? 2000 : 2) : NSNull(),
				"calls": calls,
				"startedAt": i == 3 ? 1e300 : i == 4 ? -5 : now - Double(i) * 60_000,
				"durationMs": [12.0, -40, 1e18, 0.4, 61_000, 3_700_000][i % 6],
				"outputPreview": i % 2 == 0 ? String(repeating: "output ", count: 290) : "",
				"traceId": i == 0 ? "trace-huge" : i == 5 ? "trace-empty" : i == 7 ? "trace-missing" : "trace-small-\(i)",
			])
		}
		runs.insert(runs[8], at: 9)
		runs.append(["id": 12, "code": []])
		var seen = Set<String>()
		load.runs = (decode(Lossy<Execution>.self, runs)?.items ?? []).filter { seen.insert($0.id).inserted }

		// Traces: one huge and broken, one empty, a few small.
		load.traces["trace-huge"] = decode(Trace.self, hugeTrace())
		load.traces["trace-empty"] = decode(Trace.self, ["traceId": "trace-empty", "spans": [], "events": []])
		for i in 8..<20 {
			load.traces["trace-small-\(i)"] = decode(Trace.self, ["traceId": "trace-small-\(i)", "spans": [
				["span_id": "a\(i)", "name": "codemode execute", "kind": 1, "start_us": 0, "end_us": 1000, "duration_us": 1000, "status_code": 0],
				["span_id": "b\(i)", "parent_span_id": "a\(i)", "name": "tools/call stress__tool_1", "kind": 2, "start_us": 10, "end_us": 900, "duration_us": 890, "status_code": 0, "server": "stress"],
			], "events": []])
		}

		// An approval with megabytes of arguments and a long script, and one with a broken expiry.
		let hugeArgs = "{\n" + (0..<40_000).map { "  \"key\($0)\": \"\(weird[$0 % weird.count])\"" }.joined(separator: ",\n") + "\n}"
		load.approvals = decode(Lossy<Approval>.self, [
			["id": "ap-1", "toolId": "stress__tool_9", "server": "stress", "tool": "tool_9", "title": NSNull(), "client": "claude-code",
			 "why": String(repeating: "It changes data, and here is why in many words. ", count: 200), "reason": "destructive", "args": hugeArgs,
			 "script": hugeScript, "destructive": true, "permanent": true, "createdAt": now, "expiresAt": 1e300],
			["id": "ap-2", "toolId": "x", "server": weird[3], "tool": weird[4], "client": weird[1], "why": "short", "reason": "r", "args": "{}",
			 "destructive": false, "createdAt": now, "expiresAt": -1e300],
			["id": "ap-broken"],
		])?.items ?? []

		// Questions: a form with every kind of field, odd ones among them, a huge message, a link that
		// isn't a web page, a lookalike host, and broken records.
		let fields: [String: Any] = [
			"name": ["type": "string", "title": "Name", "minLength": 2],
			"email": ["type": "string", "format": "email"],
			"count": ["type": "integer", "minimum": 1, "maximum": 10, "default": 3],
			"ratio": ["type": "number", "minimum": -1e300, "maximum": 1e300],
			"agree": ["type": "boolean", "default": true],
			"size": ["type": "string", "enum": ["s", "m", "l"], "enumNames": ["Small"]],
			"plan": ["type": "string", "oneOf": [["const": "free", "title": "Free"], ["const": "pro"], ["title": "no const"]]],
			"tags": ["type": "array", "items": ["anyOf": [["const": "a", "title": "Alpha"], ["const": "b", "title": "Beta"]]], "default": ["b", "zzz"]],
			"free": ["type": "array", "items": ["type": "string"]],
			"odd": ["type": ["string", "null"], "title": weird[4]],
			weird[1]: ["description": String(repeating: "A long description. ", count: 100)],
		]
		load.questions = decode(Lossy<Question>.self, [
			["id": "q-form", "server": "stress", "client": "claude-code", "toolId": "stress__tool_1", "mode": "form",
			 "message": String(repeating: "Tell me more, in many words. ", count: 300),
			 "schema": ["type": "object", "properties": fields, "required": ["name", "count", "tags", "missing"]],
			 "askedIn": "claude-code", "createdAt": now + 1, "expiresAt": now + 600_000],
			["id": "q-link", "server": weird[3], "mode": "url", "message": "Sign in.", "url": "https://paypa1.com.example.net/" + String(repeating: "x", count: 2000), "host": "paypa1.com.example.net", "createdAt": now + 2, "expiresAt": 1e300],
			["id": "q-file", "server": "stress", "mode": "url", "message": "Open this.", "url": "file:///etc/passwd", "createdAt": now + 3, "expiresAt": -1e300],
			["id": "q-empty", "server": "stress", "mode": "form", "message": "", "createdAt": now + 4, "expiresAt": now + 60_000],
			["id": "q-new-mode", "server": "stress", "mode": "telepathy", "message": "?", "createdAt": now, "expiresAt": now],
			["id": "q-no-url", "server": "stress", "mode": "url", "message": "?", "createdAt": now, "expiresAt": now],
			["id": "q-broken"],
		])?.items ?? []

		// Registry: 500 entries with long, odd text, and a repeated name.
		var entries: [[String: Any]] = []
		for i in 0..<500 {
			entries.append([
				"registryName": "io.example/\(i)", "suggestedName": "e\(i)", "title": i % 10 == 0 ? String(repeating: "Long Title ", count: 30) : "Entry \(i) \(weird[i % weird.count])",
				"description": i % 25 == 0 ? String(repeating: "A very long description. ", count: 400) : "Does a thing.",
				"websiteUrl": i % 4 == 0 ? NSNull() : "https://example.com/\(i)", "version": "1.0.\(i)", "official": i % 3 == 0, "publisher": "example.com",
				"install": ["kind": i % 2 == 0 ? "remote" : "package", "url": "https://mcp.example.com/\(i)", "inputs": i % 5 == 0 ? [["name": "API_KEY", "kind": "header", "required": true, "secret": true]] : []],
				"added": i % 7 == 0 ? ["server-\(i)"] : NSNull(),
			])
		}
		entries.append(entries[3])
		load.registry = decode(DiscoverList.self, ["entries": entries, "source": "popular"])?.entries ?? []

		load.agents = decode(Lossy<AgentClient>.self, (0..<30).map { ["id": "agent-\($0)", "label": "Agent \($0) \(weird[$0 % weird.count])", "present": $0 % 2 == 0, "connected": $0 % 3 == 0] })?.items ?? []

		// Icons: a 4000-pixel one, a broken one, and a tiny one.
		load.icons[load.servers.first?.name ?? "stress"] = bigPNG(4000)
		if load.servers.count > 2 { load.icons[load.servers[1].name] = Data("not an image".utf8) }
		if load.servers.count > 3 { load.icons[load.servers[2].name] = bigPNG(1) }
		return load
	}

	/// A trace built to break things: 3,000 different calls under the script, 20,000 identical ones,
	/// a repeated id, a span that is its own parent, a loop of parents, a chain 3,000 deep, absurd
	/// numbers, huge payloads, an open span, and thousands of identical events.
	private static func hugeTrace() -> [String: Any] {
		var spans: [[String: Any]] = [
			["span_id": "root", "name": "agent bridge", "kind": 1, "start_us": 0, "end_us": 9_000_000, "duration_us": 9_000_000, "status_code": 0],
			["span_id": "script", "parent_span_id": "root", "name": "codemode execute", "kind": 1, "start_us": 10, "end_us": 8_000_000, "duration_us": 7_999_990, "status_code": 0],
		]
		let bigArgs = "{" + (0..<3000).map { "\"k\($0)\": \($0)" }.joined(separator: ",") + "}"
		let bigResult = String(repeating: "result text ", count: 200_000)
		for i in 0..<3000 {
			var attributes: [String: Any] = ["gen_ai.tool.call.arguments": i % 100 == 0 ? bigArgs : "{\"i\": \(i)}", "big": 1e300, "negative": -1e20, "fraction": 0.1]
			if i % 500 == 0 { attributes["gen_ai.tool.call.result"] = bigResult }
			spans.append(["span_id": "c\(i)", "parent_span_id": "script", "name": "tools/call stress__tool_\(i)", "kind": 2, "start_us": 100 + Double(i), "end_us": 200 + Double(i), "duration_us": i % 400 == 0 ? 1e18 : i % 333 == 0 ? -50 : 100, "status_code": i % 50 == 0 ? 2 : 0, "status_message": i % 50 == 0 ? String(repeating: "failed ", count: 500) : NSNull(), "server": "stress", "attributes": attributes])
		}
		for i in 0..<20_000 {
			spans.append(["span_id": "same\(i)", "parent_span_id": "script", "name": "tools/call stress__tool_same", "kind": 2, "start_us": 5000 + Double(i), "end_us": 5001 + Double(i), "duration_us": 1, "status_code": 0, "server": "stress"])
		}
		spans.append(["span_id": "c5", "parent_span_id": "script", "name": "repeated id", "kind": 2, "start_us": 1, "status_code": 0])
		spans.append(["span_id": "self", "parent_span_id": "self", "name": "its own parent", "kind": 1, "start_us": 2, "status_code": 0])
		spans.append(["span_id": "loop-a", "parent_span_id": "loop-b", "name": "loop a", "kind": 1, "start_us": 3, "status_code": 0])
		spans.append(["span_id": "loop-b", "parent_span_id": "loop-a", "name": "loop b", "kind": 1, "start_us": 4, "status_code": 0])
		spans.append(["span_id": "orphan", "parent_span_id": "nowhere", "name": "missing parent", "kind": 1, "start_us": 5, "status_code": 0])
		spans.append(["span_id": "open", "parent_span_id": "script", "name": "still going", "kind": 2, "start_us": 6, "status_code": 0])
		for depth in 0..<3000 {
			spans.append(["span_id": "deep\(depth)", "parent_span_id": depth == 0 ? "script" : "deep\(depth - 1)", "name": "level \(depth)", "kind": 1, "start_us": 7 + Double(depth), "end_us": 8 + Double(depth), "status_code": 0])
		}
		spans.append(["span_id": 99, "name": []])
		let events: [[String: Any]] = (0..<5000).map { _ in ["time_us": 50, "span_id": "script", "event_name": "plugboard.upstream.health", "severity_text": "WARN", "attributes": ["message": "same event"]] }
		return ["traceId": "trace-huge", "spans": spans, "events": events]
	}

	private static func bigPNG(_ side: Int) -> Data {
		guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return Data() }
		NSGraphicsContext.saveGraphicsState()
		NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
		NSGradient(starting: .systemPurple, ending: .systemOrange)?.draw(in: NSRect(x: 0, y: 0, width: side, height: side), angle: 45)
		NSGraphicsContext.restoreGraphicsState()
		return rep.representation(using: .png, properties: [:]) ?? Data()
	}

	static func decode<T: Decodable>(_ type: T.Type, _ object: Any) -> T? {
		guard let data = try? JSONSerialization.data(withJSONObject: object) else { return nil }
		do {
			return try decodeJSON(T.self, from: data)
		} catch {
			say("fixtures: \(T.self) didn't decode: \(error)")
			return nil
		}
	}

	// MARK: Bench

	/// Time each page with the stress data: the first layout and draw after going there, then again
	/// once its tasks (trees, icons) have run. Saves each page to `dir`.
	@MainActor static func bench(into dir: URL) async {
		guard let window = NSApp.windows.first(where: { $0.isVisible && $0.title != "Settings" && $0.frame.width > 400 && !($0 is NSPanel) }), let content = window.contentView else {
			say("bench: no main window")
			return
		}
		// A bench runs with no one at the keyboard: without this, App Nap and display sleep can stall
		// the app for minutes and the numbers mean nothing.
		let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical, .idleDisplaySleepDisabled], reason: "Timing the pages")
		defer { ProcessInfo.processInfo.endActivity(activity) }
		let store = Store.shared
		let places: [(String, Place)] = [
			("servers", Place(page: .servers)),
			("server-5000-tools", Place(page: .servers, server: "stress")),
			("server-weird-name", Place(page: .servers, server: weird[4])),
			("activity", Place(page: .activity)),
			("discover", Place(page: .discover)),
			("agents", Place(page: .agents)),
			("servers-again", Place(page: .servers)),
		]
		for (label, place) in places {
			let started = ContinuousClock.now
			store.go(to: place)
			content.layoutSubtreeIfNeeded()
			content.displayIfNeeded()
			let first = started.duration(to: .now)
			try? await Task.sleep(for: .milliseconds(800))
			let again = ContinuousClock.now
			content.layoutSubtreeIfNeeded()
			content.displayIfNeeded()
			let settled = again.duration(to: .now)
			say("bench \(label): first \(milliseconds(first)) ms, settled \(milliseconds(settled)) ms")
			Snapshot.capture(window, to: dir.appending(path: "\(label).png"))
		}
		say("bench memory before focus: \(residentMegabytes()) MB")
		// PLUGBOARD_BENCH_FOCUS=<label> goes back and forth to one page, for sampling.
		if let focus = ProcessInfo.processInfo.environment["PLUGBOARD_BENCH_FOCUS"], let place = places.first(where: { $0.0 == focus })?.1 {
			var times: [Double] = []
			let visits = Int(ProcessInfo.processInfo.environment["PLUGBOARD_BENCH_VISITS"] ?? "") ?? 30
			for visit in 0..<visits {
				if visit % 30 == 29 { say("bench after \(visit + 1) visits: \(residentMegabytes()) MB") }
				// Back to the run loop between visits, so its autorelease pool drains as it would in use.
				try? await Task.sleep(for: .milliseconds(50))
				store.go(to: Place(page: .agents))
				content.layoutSubtreeIfNeeded()
				content.displayIfNeeded()
				try? await Task.sleep(for: .milliseconds(50))
				let started = ContinuousClock.now
				store.go(to: place)
				content.layoutSubtreeIfNeeded()
				content.displayIfNeeded()
				times.append(Double(milliseconds(started.duration(to: .now))) ?? 0)
			}
			times.sort()
			say("bench focus \(focus): median \(times[times.count / 2]) ms, worst \(times.last ?? 0) ms")
		}
		for panel in NSApp.windows where panel.isVisible && panel is NSPanel {
			Snapshot.capture(panel, to: dir.appending(path: "approval-panel.png"))
		}
		say("bench memory: \(residentMegabytes()) MB")
		// Then as the system would under pressure: freed memory goes back, and what stays is in use.
		try? await Task.sleep(for: .seconds(2))
		malloc_zone_pressure_relief(nil, 0)
		say("bench memory after relief: \(residentMegabytes()) MB")
		if ProcessInfo.processInfo.environment["PLUGBOARD_BENCH_HOLD"] != nil { try? await Task.sleep(for: .seconds(60)) } // PLUGBOARD_BENCH_HOLD: a minute to run heap or leaks on it
	}

	/// A line on stderr, which isn't buffered, so a run that hangs still shows how far it got.
	private static func say(_ line: String) {
		FileHandle.standardError.write(Data((line + "\n").utf8))
	}

	private static func milliseconds(_ duration: Duration) -> String {
		String(format: "%.1f", Double(duration.components.seconds) * 1000 + Double(duration.components.attoseconds) / 1e15)
	}

	/// The app's memory footprint, as Activity Monitor shows it (resident size also counts pages the
	/// allocator keeps after objects are freed, so it only ever grows), and the code views alive.
	private static func residentMegabytes() -> String {
		var info = task_vm_info_data_t()
		var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
		let result = withUnsafeMutablePointer(to: &info) {
			$0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
		}
		let footprint = result == KERN_SUCCESS ? Int(info.phys_footprint) / 1_048_576 : -1
		return "\(footprint) (code views alive: \(CodeView.CodeTextView.alive))"
	}
}
