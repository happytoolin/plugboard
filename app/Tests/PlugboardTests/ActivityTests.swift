import Foundation
import Testing
@testable import Plugboard

@Suite("The Activity timeline")
struct ActivityTests {
	/// A run `minutes` before noon on 2 November 2026, by an agent, calling tools.
	static func run(_ id: String, _ minutes: Double, _ client: String = "claude-code", calls: [String] = ["datadog__search_logs"], ok: Bool = true, failedCall: Bool = false, day: Double = 0) throws -> Execution {
		let noon = Date(timeIntervalSince1970: 1_793_620_800) // 2026-11-02 12:00 UTC
		let at = (noon.timeIntervalSince1970 - minutes * 60 - day * 86_400) * 1000
		let list = calls.enumerated().map { index, tool in ["id": tool, "ok": !(failedCall && index == 0), "ms": 10] as [String: Any] }
		let object: [String: Any] = ["id": id, "kind": "execute", "client": client, "code": "await tools.x()", "ok": ok, "calls": list, "startedAt": at, "durationMs": 5]
		return try JSONDecoder().decode(Execution.self, from: JSONSerialization.data(withJSONObject: object))
	}

	static var utc: Calendar {
		var calendar = Calendar(identifier: .gregorian)
		calendar.timeZone = TimeZone(identifier: "UTC")!
		return calendar
	}

	static let now = Date(timeIntervalSince1970: 1_793_620_800 + 3600)

	@Test func `groups runs by day, then by agent session`() throws {
		let runs = try [
			Self.run("a", 1),
			Self.run("b", 3, "cli"),
			Self.run("c", 5),
			Self.run("d", 40), // more than 15 minutes before c: a new session
			Self.run("e", 10, day: 1),
		].sorted { $0.startedAt > $1.startedAt }
		let days = Timeline.build(runs, now: Self.now, calendar: Self.utc)
		#expect(days.map(\.title) == ["Today", "Yesterday"])
		#expect(days[0].sessions.map { $0.runs.map(\.id) } == [["a", "c"], ["b"], ["d"]])
		#expect(days[0].sessions.map(\.client) == ["claude-code", "cli", "claude-code"])
		#expect(days[1].sessions.map { $0.runs.map(\.id) } == [["e"]])
	}

	@Test func `folds runs in a row that call the same tools`() throws {
		let runs = try [
			Self.run("a", 1, calls: ["vercel__get_runtime_logs"]),
			Self.run("b", 2, calls: ["vercel__get_runtime_logs"]),
			Self.run("c", 3, calls: ["vercel__get_runtime_logs"]),
			Self.run("d", 4, calls: ["linear__list_issues", "linear__list_issues"]),
			Self.run("e", 5, calls: ["vercel__get_runtime_logs"]),
			// The same tool, called another number of times: still the same work.
			Self.run("f", 6, calls: ["vercel__get_runtime_logs", "vercel__get_runtime_logs"]),
		]
		let items = Timeline.build(runs, now: Self.now, calendar: Self.utc)[0].sessions[0].items
		#expect(items.map { $0.runs.map(\.id) } == [["a", "b", "c"], ["d"], ["e", "f"]])
		#expect(runs[5].headline == "Get runtime logs ×2" && runs[5].toolsHeadline == "Get runtime logs")
		#expect(items[0].id == "burst-a")
		#expect(runs[3].headline == "List issues ×2")
	}

	@Test func `filters by agent, server, and failures`() throws {
		let serverOf = { (tool: String) in tool.components(separatedBy: "__").first }
		let failed = try Self.run("a", 1, "cli", calls: ["linear__list_issues"], failedCall: true)
		let fine = try Self.run("b", 2, calls: ["datadog__search_logs"])
		#expect(ActivityFilter(agent: "cli").matches(failed, serverOf: serverOf))
		#expect(!ActivityFilter(agent: "cli").matches(fine, serverOf: serverOf))
		#expect(ActivityFilter(server: "datadog").matches(fine, serverOf: serverOf))
		#expect(!ActivityFilter(server: "datadog").matches(failed, serverOf: serverOf))
		#expect(ActivityFilter(failedOnly: true).matches(failed, serverOf: serverOf))
		#expect(!ActivityFilter(failedOnly: true).matches(fine, serverOf: serverOf))
		#expect(failed.timelineDetail == "1 of 1 call failed")
		#expect(Execution.arguments(of: #"datadog__search_logs({"query":"status:error","limit":5,"tags":["a"]})"#) == #"Limit: 5, Query: status:error, Tags: ["a"]"#)
		#expect(Execution.arguments(of: "Vercel__list_teams({})") == nil)
		// Cut short by the log, so not JSON: tidied all the same.
		#expect(Execution.arguments(of: #"dd__logs({"filter":"service:a","from":"now-1h","query":"sel)"#) == #"filter: service:a, from: now-1h, query: sel"#)
	}

	@Test func `a trace starts at the run, and self time counts overlapping children once`() throws {
		let spans = [
			#"{"span_id":"bridge","name":"tools/call execute","kind":2,"role":"mcp","start_us":0,"end_us":200,"duration_us":200,"status_code":0}"#,
			#"{"span_id":"script","parent_span_id":"bridge","name":"codemode execute","kind":0,"role":"daemon","start_us":50,"end_us":150,"duration_us":100,"status_code":0}"#,
			#"{"span_id":"a","parent_span_id":"script","name":"tools/call x","server":"dd","kind":2,"start_us":60,"end_us":90,"duration_us":30,"status_code":0}"#,
			#"{"span_id":"b","parent_span_id":"script","name":"tools/call y","server":"dd","kind":2,"start_us":80,"end_us":110,"duration_us":30,"status_code":2}"#,
		]
		let trace = try JSONDecoder().decode(Trace.self, from: Data(#"{"traceId":"t","spans":[\#(spans.joined(separator: ","))],"events":[]}"#.utf8))
		let tree = TraceTree(trace: trace, showAll: false)
		#expect(tree.lines(collapsed: [], opened: []).map(\.id) == ["script", "a", "b"])
		#expect(tree.start == 50 && tree.total == 100)
		#expect(tree.allNodes.first { $0.span.id == "script" }?.selfTime == 50)
		#expect(TraceTree(trace: trace, showAll: true).lines(collapsed: [], opened: []).count == 4)
		#expect(trace.spans.map(\.service) == ["agent bridge", "plugboard", "dd", "dd"])
		#expect(trace.spans[2].operation == "x")
		#expect(tree.shown.map(\.depth) == [0, 1, 1] && tree.depth == 2)
	}

	@Test func `a result the log cut short still reads as its text`() {
		#expect(PrettyJSON.readable(#"[{"type":"text","text":"[6]:\n  - id: 1\n    name: \"A\"\n  - id: 2"#) == "[6]:\n  - id: 1\n    name: \"A\"\n  - id: 2…")
		#expect(PrettyJSON.cutTextContent("plain text") == nil)
	}

	@Test func `a trace holds up on a chain 50,000 deep`() throws {
		var spans = [#"{"span_id":"d0","name":"codemode execute","kind":0,"start_us":0,"end_us":100000,"duration_us":100000,"status_code":0}"#]
		for i in 1..<50_000 {
			spans.append(#"{"span_id":"d\#(i)","parent_span_id":"d\#(i - 1)","name":"step","kind":0,"start_us":\#(i),"end_us":\#(100_000 - i),"duration_us":\#(100_000 - 2 * i),"status_code":0}"#)
		}
		let trace = try JSONDecoder().decode(Trace.self, from: Data(#"{"traceId":"t","spans":[\#(spans.joined(separator: ","))],"events":[]}"#.utf8))
		let tree = TraceTree(trace: trace, showAll: false)
		#expect(tree.depth == 50_000)
		#expect(tree.allNodes.first { $0.span.id == "d0" }?.selfTime == 2)
	}

	@Test func `JSON inside a string is unpacked, and a reply's own words are its gist`() {
		// ClickHouse's reply: not isError, its error in a message, with the HTTP body as escaped JSON.
		func json(_ value: Any) -> String { String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self) }
		let body = json(["requestId": "r1", "error": "FORBIDDEN: Service does not allow MCP calls", "status": 403])
		let text = json(["result": ["message": "Failed to retrieve service details: HTTP 403: \(body)", "status": "error"]])
		let reply = json([["type": "text", "text": text]])
		#expect(PrettyJSON.gist(reply) == PrettyJSON.Gist(text: "Failed to retrieve service details: HTTP 403: FORBIDDEN: Service does not allow MCP calls", error: true))
		#expect(PrettyJSON.gist(#"{"error":{"code":5,"message":"Not found"}}"#) == PrettyJSON.Gist(text: "Not found", error: true))
		#expect(PrettyJSON.gist(#"{"message":"Created ENG-12"}"#) == PrettyJSON.Gist(text: "Created ENG-12", error: false))
		#expect(PrettyJSON.gist(#"{"ok":false,"message":"Rate limited"}"#)?.error == true)
		#expect(PrettyJSON.gist(#"{"rows":[1,2]}"#) == nil)
		#expect(PrettyJSON.gist("plain text") == nil)
		#expect(PrettyJSON.gist(#"[{"message":"a"},{"message":"b"}]"#) == nil)
		#expect(PrettyJSON.gist(#"[{"error":"Forbidden"},{"error":"Forbidden"}]"#) == PrettyJSON.Gist(text: "Forbidden", error: true))
		#expect(PrettyJSON.gist(#"[{"rows":[1]},{"error":"Timed out"}]"#) == PrettyJSON.Gist(text: "Timed out", error: true))
		#expect(PrettyJSON.gist("Script completed in 1.1s · 2 calls\n\n[{\"result\":{\"status\":\"error\",\"message\":\"No\"}},{\"result\":{\"status\":\"error\",\"message\":\"No\"}}]") == PrettyJSON.Gist(text: "No", error: true))
		// A string that is wholly JSON is indented with the rest; words around JSON stay as they are.
		#expect(PrettyJSON.format(#"{"body":"{\"a\":1}","note":"x {\"b\":2}"}"#) == "{\n  \"body\" : {\n    \"a\" : 1\n  },\n  \"note\" : \"x {\\\"b\\\":2}\"\n}")
	}

	@Test func `names made for code read as words`() {
		#expect(Readable.tool("clickhouse_cloud__get_service_details") == "Get service details")
		#expect(Readable.tool("Vercel__getRuntimeLogs") == "Get runtime logs")
		#expect(Readable.tool("supabase__execute_sql") == "Execute SQL")
		#expect(Readable.tool("posthog__exec") == "Exec")
		#expect(Readable.field("organizationId") == "Organization ID")
		#expect(Readable.field("project_ids") == "Project IDs")
		#expect(Readable.field("max_tokens") == "Max tokens")
		let fields = Readable.fields(#"{"serviceId":"s1","limit":5,"tags":["a"],"dry":true}"#)
		#expect(fields?.map(\.label) == ["Service ID", "Limit", "Tags", "Dry"])
		#expect(fields?.map(\.value) == ["s1", "5", #"["a"]"#, "yes"])
		#expect(Readable.fields(#"{"cut": "x"#) == nil)
	}

	@Test func `calls of one tool are told apart by the argument that differs`() throws {
		func call(_ id: String, _ query: String) -> String {
			let args = #"{\"projectId\":\"prj_1\",\"query\":\"\#(query)\",\"limit\":5}"#
			return #"{"span_id":"\#(id)","parent_span_id":"script","name":"tools/call get_runtime_logs","server":"Vercel","kind":2,"start_us":1,"end_us":2,"duration_us":1,"status_code":0,"attributes":{"gen_ai.tool.call.arguments":"\#(args)"}}"#
		}
		let spans = [#"{"span_id":"script","name":"codemode execute","kind":0,"start_us":0,"end_us":3,"duration_us":3,"status_code":0}"#, call("a", "napi"), call("b", "argon2"), call("c", "napi")]
		let trace = try JSONDecoder().decode(Trace.self, from: Data(#"{"traceId":"t","spans":[\#(spans.joined(separator: ","))],"events":[]}"#.utf8))
		let telling = TraceView.tellingFields(TraceTree(trace: trace, showAll: false).allNodes)
		#expect(telling == ["a": "Query", "b": "Query", "c": "Query"])
	}
}
