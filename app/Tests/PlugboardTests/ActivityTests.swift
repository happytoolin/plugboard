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
		]
		let items = Timeline.build(runs, now: Self.now, calendar: Self.utc)[0].sessions[0].items
		#expect(items.map { $0.runs.map(\.id) } == [["a", "b", "c"], ["d"], ["e"]])
		#expect(items[0].id == "burst-a")
		#expect(runs[3].headline == "list_issues ×2")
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
		#expect(Execution.arguments(of: #"datadog__search_logs({"query":"status:error","limit":5,"tags":["a"]})"#) == #"limit: 5, query: status:error, tags: ["a"]"#)
		#expect(Execution.arguments(of: "Vercel__list_teams({})") == nil)
		// Cut short by the log, so not JSON: tidied all the same.
		#expect(Execution.arguments(of: #"dd__logs({"filter":"service:a","from":"now-1h","query":"sel)"#) == #"filter: service:a, from: now-1h, query: sel"#)
	}
}
