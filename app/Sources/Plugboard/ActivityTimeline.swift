import Foundation

/// The last 24 hours' totals from the daemon (`/api/log/stats`), for Overview.
struct ActivityStats: Decodable, Sendable, Equatable {
	let since: Double
	let runs: Int
	let failedRuns: Int
	let calls: Int
	let failedCalls: Int
	let agents: [Agent]
	let slowest: Slowest?
	/// Runs in each hour since `since`, oldest first.
	let hourly: [Int]
	/// Of those, the runs that failed or had a failed call (empty from an older daemon).
	var failedHourly: [Int] = []
	/// The most called tools, most first.
	var tools: [ToolUse] = []
	/// The same totals for the window before, for "since yesterday" (none from an older daemon).
	var previous: Totals?
	/// What stayed out of the agents' context (none from an older daemon).
	var savings: Savings?
	/// The upstream tools' definitions, which agents never load through Plugboard.
	var definitions: Definitions?
	/// Every tool called in the window, once each.
	var usedTools: [String] = []
	/// Calls to every tool in the window, most first.
	var usage: [Usage] = []

	struct Usage: Decodable, Sendable, Equatable {
		let tool: String
		let calls: Int
		let failedCalls: Int
	}

	struct Savings: Decodable, Sendable, Equatable {
		/// Runs that recorded how much their servers sent back.
		let runs: Int
		let sentBytes: Double
		let readChars: Double
		let keptOut: Double
		/// Calls refused before sending, for wrong arguments.
		let caught: Int
	}

	struct Definitions: Decodable, Sendable, Equatable {
		let tools: Int
		let chars: Double
	}

	struct ToolUse: Decodable, Sendable, Equatable, Identifiable {
		let tool: String
		let calls: Int
		let failedCalls: Int
		let avgMs: Double
		var id: String { tool }
	}

	struct Totals: Decodable, Sendable, Equatable {
		let runs: Int
		let failedRuns: Int
		let calls: Int
		let failedCalls: Int
	}

	struct Agent: Decodable, Sendable, Equatable {
		let client: String
		let runs: Int
	}

	struct Slowest: Decodable, Sendable, Equatable {
		let tool: String
		let avgMs: Double
		let calls: Int
	}
}

extension ActivityStats {
	private enum Keys: String, CodingKey { case since, runs, failedRuns, calls, failedCalls, agents, slowest, hourly, failedHourly, tools, previous, savings, definitions, usedTools, usage }

	/// The fields an older daemon doesn't send default to empty.
	init(from decoder: Decoder) throws {
		let c = try decoder.container(keyedBy: Keys.self)
		self.init(
			since: try c.decode(Double.self, forKey: .since),
			runs: try c.decode(Int.self, forKey: .runs),
			failedRuns: try c.decode(Int.self, forKey: .failedRuns),
			calls: try c.decode(Int.self, forKey: .calls),
			failedCalls: try c.decode(Int.self, forKey: .failedCalls),
			agents: try c.decode([Agent].self, forKey: .agents),
			slowest: try c.decodeIfPresent(Slowest.self, forKey: .slowest),
			hourly: try c.decode([Int].self, forKey: .hourly),
			failedHourly: (try? c.decodeIfPresent([Int].self, forKey: .failedHourly)) ?? [],
			tools: (try? c.decodeIfPresent([ToolUse].self, forKey: .tools)) ?? [],
			previous: try? c.decodeIfPresent(Totals.self, forKey: .previous),
			savings: try? c.decodeIfPresent(Savings.self, forKey: .savings),
			definitions: try? c.decodeIfPresent(Definitions.self, forKey: .definitions),
			usedTools: (try? c.decodeIfPresent([String].self, forKey: .usedTools)) ?? [],
			usage: (try? c.decodeIfPresent([Usage].self, forKey: .usage)) ?? []
		)
	}
}

/// Which runs Activity lists: one agent, one server, failures only, or any mix of them.
struct ActivityFilter: Equatable {
	var agent: String?
	var server: String?
	var failedOnly = false

	var isEmpty: Bool { agent == nil && server == nil && !failedOnly }

	/// `serverOf` names the server a tool id belongs to.
	func matches(_ run: Execution, serverOf: (String) -> String?) -> Bool {
		if let agent, run.client != agent { return false }
		if failedOnly, run.ok, run.failedCalls == 0 { return false }
		if let server, !run.callGroups.contains(where: { serverOf($0.tool) == server }) { return false }
		return true
	}
}

/// Runs laid out as Activity shows them: by day, then by agent session, with runs that repeat the
/// same calls back to back folded into one line.
enum Timeline {
	struct Day: Identifiable, Equatable {
		let id: Date
		let title: String
		var sessions: [Session]
	}

	/// One agent's runs with no pause longer than `gap` between them.
	struct Session: Identifiable, Equatable {
		let id: String
		let client: String
		var runs: [Execution]
		var start: Date { runs.last?.date ?? .distantPast }
		var end: Date { runs.first?.date ?? .distantPast }

		/// The runs as lines: two or more in a row that call the same tools, however often, fold into one.
		var items: [Item] {
			var items: [Item] = []
			var index = 0
			while index < runs.count {
				var next = index + 1
				while next < runs.count, runs[next].foldKey == runs[index].foldKey { next += 1 }
				items.append(next - index > 1 ? .burst(Array(runs[index..<next])) : .run(runs[index]))
				index = next
			}
			return items
		}
	}

	enum Item: Identifiable, Equatable {
		case run(Execution)
		case burst([Execution])

		var id: String {
			switch self {
			case let .run(run): run.id
			case let .burst(runs): "burst-\(runs.first?.id ?? "")"
			}
		}

		var runs: [Execution] {
			switch self {
			case let .run(run): [run]
			case let .burst(runs): runs
			}
		}
	}

	/// A pause longer than this starts a new session.
	static let gap: TimeInterval = 15 * 60

	/// Runs newest first in, days newest first out; in a day, the session with the latest run first.
	static func build(_ runs: [Execution], now: Date = .now, calendar: Calendar = .current) -> [Day] {
		var days: [Day] = []
		for run in runs {
			let day = calendar.startOfDay(for: run.date)
			if days.last?.id != day {
				days.append(Day(id: day, title: title(of: day, now: now, calendar: calendar), sessions: []))
			}
			// The agent's session that this run continues: its oldest run began less than `gap` after this one.
			var sessions = days[days.count - 1].sessions
			if let open = sessions.lastIndex(where: { $0.client == run.client }), sessions[open].start.timeIntervalSince(run.date) <= gap {
				sessions[open].runs.append(run)
			} else {
				sessions.append(Session(id: run.id, client: run.client, runs: [run]))
			}
			days[days.count - 1].sessions = sessions
		}
		return days
	}

	static func title(of day: Date, now: Date, calendar: Calendar) -> String {
		if calendar.isDate(day, inSameDayAs: now) { return "Today" }
		if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(day, inSameDayAs: yesterday) { return "Yesterday" }
		return day.formatted(.dateTime.weekday(.wide).day().month(.wide))
	}
}

extension Execution {
	/// The line under a run's tools: why it failed, what the reply says about itself, or a call's
	/// arguments. Nil for a script that said nothing: the view names its servers.
	static func detail(error: String?, failedCalls: Int, calls: Int, kind: String, code: String, gist: PrettyJSON.Gist?, callGroups: [CallGroup]) -> String? {
		if let error {
			let line = error.split(whereSeparator: \.isNewline).first.map(String.init) ?? error
			return String(line.prefix(200))
		}
		if failedCalls > 0 { return "\(failedCalls) of \(plural(calls, "call")) failed" }
		// What the reply says about itself beats what was asked: "Forbidden…", "Created ENG-12".
		if let gist { return String(gist.text.prefix(200)) }
		if kind == "call" { return arguments(of: code) }
		// A script's first line is code: the view names the servers it used instead.
		return nil
	}

	/// A direct call's arguments in short, `server__tool({"query":"x","limit":5})` as `query: x, limit: 5`.
	static func arguments(of code: String) -> String? {
		guard let open = code.firstIndex(of: "("), let close = code.lastIndex(of: ")"), open < close else { return nil }
		let inside = String(code[code.index(after: open)..<close].prefix(100_000))
		guard let object = (try? JSONSerialization.jsonObject(with: Data(inside.utf8))) as? [String: Any] else {
			// The log keeps the first 500 characters of a call, so long arguments come cut and
			// don't parse: tidy their keys the same way.
			guard !inside.isEmpty, inside != "{}" else { return nil }
			let tidy = inside.prefix(400)
				.replacing(/^\{\s*"/, with: "")
				.replacing(/"\s*:\s*"?/, with: ": ")
				.replacing(/"?\s*,\s*"/, with: ", ")
			return String(tidy.prefix(200))
		}
		guard !object.isEmpty else { return nil }
		let parts = object.keys.sorted().map { key -> String in
			let value = object[key]
			let text: String
			if let string = value as? String {
				text = string
			} else if let value, JSONSerialization.isValidJSONObject([value]), let data = try? JSONSerialization.data(withJSONObject: [value]), let json = String(data: data, encoding: .utf8) {
				text = String(json.dropFirst().dropLast())
			} else {
				text = "\(value ?? "null")"
			}
			return "\(Readable.field(key)): \(text.prefix(80))"
		}
		return String(parts.joined(separator: ", ").prefix(200))
	}
}

/// Trace lookup failures that repeating the same lookup cannot fix.
enum TraceNotice {
	static func message(for error: String) -> String? {
		if error.hasPrefix("No trace, span, or execution with id ") ||
			error.hasPrefix("No trace or span starts with ") || error == "There are no traces yet." {
			return "No detailed trace is available for this run."
		}
		if error.contains(" matches several traces (") || error.localizedCaseInsensitiveContains("trace was deleted") {
			return error
		}
		return nil
	}
}
