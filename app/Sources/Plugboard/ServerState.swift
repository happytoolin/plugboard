import Foundation

// What is true of a server right now, worked out in one place, so its row, its page, and Overview
// never say different things about it.

extension Server {
	/// The groups of the Servers list, in the order they matter to a person.
	enum Group: String, CaseIterable, Identifiable {
		case needsYou = "Needs you"
		case connecting = "Connecting"
		case ready = "Ready"
		case off = "Off"
		var id: Self { self }
	}

	/// Loading its tools isn't waiting for anyone, so it is a group of its own, never "Needs you".
	var group: Group {
		if !enabled { return .off }
		if status == "not-loaded" { return .connecting }
		return needsUser ? .needsYou : .ready
	}

	/// Tools agents can use, and how many there are when some are off: "51 tools", "49 of 51 tools on".
	var toolsText: String? {
		guard let tools, tools > 0 else { return nil }
		guard let toolsOff, toolsOff > 0 else { return plural(tools, "tool") }
		return "\(max(0, tools - toolsOff).formatted()) of \(plural(tools, "tool")) on"
	}

	/// The secrets it still needs, as a phrase: "DATABASE_URL", "API_KEY and API_SECRET".
	var missingText: String {
		guard let missingSecrets, !missingSecrets.isEmpty else { return "its secret" }
		return missingSecrets.formatted(.list(type: .and).locale(Locale(identifier: "en")))
	}

	/// Why its last connection failed; nil unless it did.
	var trouble: ServerTrouble? { status == "error" ? ServerTrouble(message: message ?? "", server: self) : nil }
}

/// Why a server's last connection failed, as far as its message tells: what to call it, what it means,
/// and whether the address is what has to change. The message is the daemon's, written for agents too
/// (daemon/src/upstream/connection.ts).
struct ServerTrouble: Equatable {
	let title: String
	let detail: String
	/// Trying again can't help while the address is wrong, so changing it is offered first.
	var address = false
	/// Where the server said it is now.
	var movedTo: String?

	/// Plugboard tries a failed server again after five minutes (RETRY_ERROR_MS in daemon.ts).
	private static let again = "Plugboard tries again every few minutes."

	init(message: String, server: Server) {
		let text = Self.plain(message, server: server)
		let status = message.firstMatch(of: /(?:HTTP|status) (\d{3})/).flatMap { Int($0.1) }
		let local = server.kind == "stdio"
		if let moved = message.firstMatch(of: /moved to (https?:\/\/[^\s]+)/) {
			title = "Moved to a new address"
			detail = "It says it is at \(moved.1) now. Plugboard doesn’t take your keys to another site by itself."
			address = true
			movedTo = String(moved.1)
		} else if let failure = message.firstMatch(of: /tool list failed: (.+)/) {
			title = "Couldn’t list its tools"
			detail = "It connects, but listing its tools fails: \(Self.sentence(Self.plain(String(failure.1), server: server), capital: false))"
		} else if let status, status == 404 || status == 410 {
			title = "Address not found (\(status))"
			detail = "There is no MCP server at this address. It may have moved: look up its current URL."
			address = true
		} else if status == 401 || status == 403 {
			title = "Access refused (\(status ?? 403))"
			detail = "The key or account it uses may be wrong, or may not have access."
		} else if status == 429 {
			title = "Too many requests (429)"
			detail = "It asked Plugboard to slow down. \(Self.again)"
		} else if let status, status >= 500 {
			title = "Server problem (\(status))"
			detail = "The problem is on its side. \(Self.again)"
		} else if let host = message.firstMatch(of: /ENOTFOUND ([^\s]+)/) {
			title = "Address not found"
			detail = "There is no site called \(host.1). Check the URL for a typo."
			address = true
		} else if local, message.contains("ENOENT") {
			title = "Command not found"
			detail = "macOS can’t find “\(server.command?.split(separator: " ").first.map(String.init) ?? "its command")”. Install it, then try again."
		} else if let exit = message.firstMatch(of: /exited(?: with code (\d+))?/) {
			title = "Stopped while starting"
			detail = "Its command ended\(exit.1.map { " with code \($0)" } ?? "") before it was ready."
		} else if message.localizedCaseInsensitiveContains("timed out") {
			title = "Didn’t answer in time"
			detail = "It may be slow or down. \(Self.again)"
		} else if message.contains("ECONNREFUSED") || message.contains("Unable to connect") {
			title = "Can’t connect"
			detail = "Nothing answers at its address. It may be down, or not running. \(Self.again)"
		} else {
			title = "Can’t connect"
			detail = text.isEmpty ? Self.again : Self.sentence(text)
		}
	}

	/// The daemon's message as this app may show it: the server by its name, without the parts that
	/// tell agents where the user can read more.
	static func plain(_ message: String, server: Server) -> String {
		var text = message.replacing(/\s?Its (?:reply|output) is in [^.]*\./, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
		if text.hasPrefix(server.name + " ") { text = server.displayName + text.dropFirst(server.name.count) }
		return text
	}

	/// One capital at the start and one full stop at the end, whatever it came with.
	static func sentence(_ text: String, capital: Bool = true) -> String {
		var text = text.trimmingCharacters(in: .whitespacesAndNewlines)
		guard let first = text.first, let last = text.last else { return text }
		if capital { text = first.uppercased() + text.dropFirst() }
		return ".!?…".contains(last) ? text : text + "."
	}
}

/// What the Tools section of a server's page says besides the tools: that they are on their way, why
/// there are none, or why the ones listed can't be used now.
enum ToolsNote: Equatable {
	case loading(String)
	case note(String)

	/// `listed` is how many tools the page has, or nil while Plugboard hasn't answered.
	init?(_ server: Server, listed: Int?, signingIn: Bool = false) {
		let known = server.tools ?? 0
		let some = (listed ?? 0) > 0
		// The list is on this Mac: it comes in a moment, whatever state the server is in.
		if listed == nil, known > 0 {
			self = .loading("Loading \(plural(known, "tool"))…")
			return
		}
		guard server.enabled else {
			self = .note(some ? "Agents can’t use these while \(server.displayName) is off." : "Turn on \(server.displayName) to load its tools.")
			return
		}
		switch server.status {
		case "needs-auth", "auth-expired":
			let again = server.status == "auth-expired" ? "sign in again" : "sign in"
			self = .note(some ? "Agents can’t use these until you \(again)." : signingIn ? "Its tools show here once you finish signing in." : "\(ServerTrouble.sentence(again + " to see its tools"))")
		case "needs-secret":
			self = .note(some ? "Agents can’t use these until you set \(server.missingText)." : "Set \(server.missingText) to see its tools.")
		case "error":
			self = .note(some ? "Agents can’t use these until it connects again." : "Its tools show here once it connects.")
		case "not-loaded":
			self = .loading("Asking \(server.displayName) for its tools…")
		default:
			if some { return nil }
			self = listed == nil ? .loading("Loading its tools…") : .note("\(server.displayName) has no tools.")
		}
	}
}

/// What a new user still has to do before an agent uses a server through Plugboard. Read from what
/// Plugboard has, never remembered, so a step done elsewhere (the terminal, another window) counts.
struct Setup: Equatable {
	enum Step: Int, CaseIterable, Identifiable {
		case servers, agent, run
		var id: Self { self }
	}

	let done: Set<Step>
	/// Agents connected but still open from before: they load Plugboard when they start again.
	let restart: [String]

	init(servers: [Server], agents: [AgentClient], runs: [Execution]) {
		var done: Set<Step> = []
		if !servers.isEmpty { done.insert(.servers) }
		let connected = agents.filter(\.connected)
		// A run by an agent proves one is connected, also one set up by hand that this app can't see.
		if connected.contains(where: { $0.needsRestart != true }) || runs.contains(where: { $0.client != "cli" }) { done.insert(.agent) }
		if !runs.isEmpty { done.insert(.run) }
		self.done = done
		restart = done.contains(.agent) ? [] : connected.filter { $0.needsRestart == true }.map(\.label)
	}

	var complete: Bool { done.count == Step.allCases.count }
	/// The step to do now.
	var next: Step? { Step.allCases.first { !done.contains($0) } }
}

/// How often a server was called in the last 24 hours, and how many of those calls failed.
struct ServerUse: Equatable {
	var calls = 0
	var failed = 0
}

extension Store {
	/// The last 24 hours' calls by server name. Plugboard's own tools are left out.
	var usage: [String: ServerUse] {
		var totals: [String: ServerUse] = [:]
		for use in activityStats?.usage ?? [] where !use.tool.hasPrefix("plugboard__") {
			let name = server(forTool: use.tool)?.name ?? use.tool.components(separatedBy: "__").first ?? use.tool
			totals[name, default: ServerUse()].calls += use.calls
			totals[name, default: ServerUse()].failed += use.failedCalls
		}
		return totals
	}
}
