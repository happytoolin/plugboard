import CryptoKit
import Foundation

/// Where Plugboard keeps its files; the same places the CLI uses (daemon/src/paths.ts).
enum Paths {
	static let home = FileManager.default.homeDirectoryForCurrentUser
	static let state = home.appending(path: "Library/Application Support/Plugboard")
	static let token = state.appending(path: "token")
	static let config = home.appending(path: ".config/plugboard/config.jsonc")
	static let logs = home.appending(path: "Library/Logs/Plugboard")
	static let launchAgent = home.appending(path: "Library/LaunchAgents/dev.plugboard.daemon.plist")

	/// The `plug` CLI, for what the API does not cover (adding servers, secrets, agents, import).
	static var plug: URL? {
		[home.appending(path: ".local/bin/plug"), URL(filePath: "/opt/homebrew/bin/plug"), URL(filePath: "/usr/local/bin/plug")]
			.first { FileManager.default.isExecutableFile(atPath: $0.path(percentEncoded: false)) }
	}
}

// MARK: - API models

/// A list read item by item: an item the app can't read (a newer daemon's shape, a corrupt record)
/// is left out, instead of failing the whole list and the screen with it.
struct Lossy<Element: Decodable>: Decodable {
	var items: [Element] = []

	init(from decoder: Decoder) throws {
		var container = try decoder.unkeyedContainer()
		items.reserveCapacity(container.count ?? 0)
		while !container.isAtEnd {
			if let item = try? container.decode(Element.self) {
				items.append(item)
			} else if (try? container.decode(JSONValue.self)) == nil {
				// Not even JSON: stop rather than loop on the same item.
				break
			}
		}
	}
}

struct DaemonStatus: Decodable, Sendable {
	let version: String
	let servers: [Server]
	let policy: Policy?
	/// Whether agents may change Plugboard's settings: open, ask, or locked. Only the app sets it.
	let agentChanges: String?

	struct Policy: Decodable, Sendable {
		/// auto, allow, ask, or deny: for tools no rule names.
		let level: String
		let rules: Int
		enum CodingKeys: String, CodingKey { case level = "default", rules }
	}

	private enum CodingKeys: String, CodingKey { case version, servers, policy, agentChanges }

	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		version = try container.decode(String.self, forKey: .version)
		servers = try container.decode(Lossy<Server>.self, forKey: .servers).items
		policy = try? container.decodeIfPresent(Policy.self, forKey: .policy)
		agentChanges = try? container.decodeIfPresent(String.self, forKey: .agentChanges)
	}
}

/// The daemon's answer to setting the agent lock.
struct LockState: Decodable, Sendable {
	let agentChanges: String
}

struct Server: Decodable, Identifiable, Hashable, Sendable {
	var id: String { name }
	/// Its id: what commands, links, and tool ids use.
	let name: String
	/// The name as people write it (ClickHouse Cloud, AWS), for showing. Older daemons send none.
	let title: String?
	let kind: String
	let enabled: Bool
	let readOnly: Bool
	let note: String?
	let tools: Int?
	let status: String?
	let usable: Bool?
	let message: String?
	let fix: String?
	let missingSecrets: [String]?
	let era: Era?
	/// What it connects to: a URL (with secret references, never values) or a command line.
	let url: String?
	let command: String?
	let disabledTools: [String]?
	/// Names of the headers that carry a saved key, never the key.
	let keyHeaders: [String]?
	let toolsOff: Int?
	let health: Health?

	struct Era: Decodable, Hashable, Sendable {
		let era: String
		let protocolVersion: String
	}

	/// What a failed connection left behind: the server's reply, or a local server's last output. For the user only.
	struct Health: Decodable, Hashable, Sendable {
		let detail: String?
	}

	/// Needs something from the user before it can be used.
	var displayName: String { title.flatMap { $0.isEmpty ? nil : $0 } ?? name }
	var needsUser: Bool { enabled && usable == false && status != "not-loaded" }
	var canSignIn: Bool { status == "needs-auth" || status == "auth-expired" }
	/// Tool ids use the server name with "-" as "_" (chrome-devtools → chrome_devtools__…).
	var toolPrefix: String { name.replacingOccurrences(of: "-", with: "_") + "__" }
}

struct Execution: Decodable, Identifiable, Sendable, Equatable {
	let id: String
	let kind: String
	let client: String
	let code: String
	let ok: Bool
	let error: String?
	let calls: [Call]
	let startedAt: Double
	let durationMs: Double
	let outputPreview: String?
	/// How much of the run's output the agent read, in characters.
	let outputChars: Double?
	let traceId: String?
	/// Worked out once, when read, not on every redraw: a script can be megabytes and make
	/// thousands of calls.
	let summary: String
	let lines: Int
	let failedCalls: Int
	let callGroups: [CallGroup]
	/// What it did in words: the tools it called ("Get service details ×2"), or its first line.
	let headline: String
	/// The same without counts ("Get service details"): the name of a row of runs folded together.
	let toolsHeadline: String
	/// Runs in a row with the same key fold into one line: the tools they called, however often.
	let foldKey: String
	/// What its output says about itself (`PrettyJSON.gist`): a direct call's reply, or the script's result.
	let outputGist: PrettyJSON.Gist?
	/// The line under the run on the Activity timeline (see `detail(of:)`).
	let timelineDetail: String?
	/// It went through, but a reply says something went wrong: drawn amber, not red.
	var mentionsError: Bool { ok && failedCalls == 0 && outputGist?.error == true }

	struct Call: Decodable, Sendable, Equatable {
		/// The tool id, for example linear__list_issues.
		let id: String
		let ok: Bool
		let ms: Double
		/// How big the server's reply was, in bytes (runs logged before this was kept have none).
		var bytes: Double?
	}

	/// One tool's calls in a run: the run at a glance.
	struct CallGroup: Sendable, Equatable {
		let tool: String
		let count: Int
		let failed: Int
	}

	var date: Date { Date(timeIntervalSince1970: startedAt.isFinite ? startedAt / 1000 : 0) }

	/// What the servers sent back and what the agent read of it, when the run recorded both.
	var footprint: (sent: Double, read: Double)? {
		let sent = calls.reduce(0.0) { $0 + (($1.bytes ?? 0).isFinite ? $1.bytes ?? 0 : 0) }
		guard sent > 0, let read = outputChars, read.isFinite else { return nil }
		return (sent, read)
	}

	private enum CodingKeys: String, CodingKey { case id, kind, client, code, ok, error, calls, startedAt, durationMs, outputPreview, outputChars, traceId }

	/// Only the id is required; anything else missing or of the wrong type reads as empty.
	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		id = try container.decode(String.self, forKey: .id)
		kind = (try? container.decode(String.self, forKey: .kind)) ?? "execute"
		client = (try? container.decode(String.self, forKey: .client)) ?? "unknown"
		code = (try? container.decode(String.self, forKey: .code)) ?? ""
		ok = (try? container.decode(Bool.self, forKey: .ok)) ?? false
		error = try? container.decodeIfPresent(String.self, forKey: .error)
		calls = (try? container.decode(Lossy<Call>.self, forKey: .calls))?.items ?? []
		startedAt = (try? container.decode(Double.self, forKey: .startedAt)) ?? 0
		durationMs = (try? container.decode(Double.self, forKey: .durationMs)) ?? 0
		outputPreview = try? container.decodeIfPresent(String.self, forKey: .outputPreview)
		outputChars = try? container.decodeIfPresent(Double.self, forKey: .outputChars)
		traceId = try? container.decodeIfPresent(String.self, forKey: .traceId)
		summary = Self.summary(of: code, kind: kind)
		lines = code.utf8.reduce(1) { $1 == 10 ? $0 + 1 : $0 }
		failedCalls = calls.reduce(0) { $1.ok ? $0 : $0 + 1 }
		callGroups = Self.groups(calls)
		headline = Self.headline(callGroups, summary: summary)
		toolsHeadline = Self.headline(callGroups.map { CallGroup(tool: $0.tool, count: 1, failed: $0.failed) }, summary: summary)
		foldKey = callGroups.isEmpty ? "line\u{0}\(summary)" : "tools\u{0}" + callGroups.map(\.tool).sorted().joined(separator: "\u{0}")
		outputGist = outputPreview.flatMap(PrettyJSON.gist)
		timelineDetail = Self.detail(error: error, failedCalls: failedCalls, calls: calls.count, kind: kind, code: code, gist: outputGist, callGroups: callGroups)
	}

	/// The script's first meaningful line, short enough for one row. Stops at the first line rather
	/// than splitting the whole script.
	static func summary(of code: String, kind: String) -> String {
		var found: String?
		code.enumerateLines { line, stop in
			let trimmed = line.trimmingCharacters(in: .whitespaces)
			if !trimmed.isEmpty, !trimmed.hasPrefix("// @options") {
				found = trimmed
				stop = true
			}
		}
		return found.map { String($0.prefix(240)) } ?? kind
	}

	/// Calls grouped by tool, most used first.
	static func groups(_ calls: [Call]) -> [CallGroup] {
		var counts: [String: (count: Int, failed: Int)] = [:]
		var order: [String] = []
		for call in calls {
			if counts[call.id] == nil { order.append(call.id) }
			counts[call.id, default: (0, 0)].count += 1
			if !call.ok { counts[call.id, default: (0, 0)].failed += 1 }
		}
		// Ties keep the order of first use, so the same run always reads the same.
		return order.enumerated()
			.map { (index: $0.offset, group: CallGroup(tool: $0.element, count: counts[$0.element]?.count ?? 0, failed: counts[$0.element]?.failed ?? 0)) }
			.sorted { $0.group.count != $1.group.count ? $0.group.count > $1.group.count : $0.index < $1.index }
			.map(\.group)
	}
}

/// One tool of a server, with what decides its fate: on or off, and its policy (`/api/tools`).
struct ToolInfo: Decodable, Identifiable, Sendable {
	let id: String
	let name: String
	let title: String?
	let description: String
	let annotations: JSONValue?
	var on: Bool
	let offBy: String?
	let policy: Decision
	/// The level of a rule naming exactly this tool, if there is one.
	let rule: String?
	/// From the safety review: what the labels say, and what they miss.
	let kind: String?
	let flags: [Flag]?

	struct Decision: Decodable, Sendable {
		let level: String
		let reason: String
	}

	struct Flag: Decodable, Sendable, Hashable {
		/// anything, secrets, or label.
		let type: String
		let text: String
	}

	var readOnly: Bool { annotations?["readOnlyHint"] == .bool(true) }
	var destructive: Bool { annotations?["destructiveHint"] == .bool(true) }
}

/// A safety review of one server's tools (`/api/review`).
struct ServerReview: Decodable, Sendable {
	let total: Int
	let summary: String
	let suggestions: [Suggestion]

	/// Only ever stricter: ask before a tool runs.
	struct Suggestion: Decodable, Identifiable, Sendable {
		let id: String
		let text: String
	}
}

/// Span attributes and event payloads: whatever JSON the daemon recorded.
indirect enum JSONValue: Decodable, Sendable, Hashable {
	case string(String)
	case number(Double)
	case bool(Bool)
	case array([JSONValue])
	case object([String: JSONValue])
	case null

	init(from decoder: Decoder) throws {
		let container = try decoder.singleValueContainer()
		if container.decodeNil() { self = .null }
		else if let value = try? container.decode(Bool.self) { self = .bool(value) }
		else if let value = try? container.decode(Double.self) { self = .number(value) }
		else if let value = try? container.decode(String.self) { self = .string(value) }
		else if let value = try? container.decode([JSONValue].self) { self = .array(value) }
		else { self = .object(try container.decode([String: JSONValue].self)) }
	}

	subscript(key: String) -> JSONValue? {
		if case let .object(object) = self { return object[key] }
		return nil
	}

	var string: String? {
		switch self {
		case let .string(value): value
		case let .number(value): wholeNumberText(value) ?? String(value)
		case let .bool(value): String(value)
		default: nil
		}
	}

	var objectKeys: [String] {
		if case let .object(object) = self { return object.keys.sorted() }
		return []
	}
}

struct Trace: Decodable, Sendable {
	let traceId: String
	let spans: [Span]
	let events: [Event]

	private enum CodingKeys: String, CodingKey { case traceId, spans, events }

	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		traceId = try container.decode(String.self, forKey: .traceId)
		spans = (try? container.decode(Lossy<Span>.self, forKey: .spans))?.items ?? []
		events = (try? container.decode(Lossy<Event>.self, forKey: .events))?.items ?? []
	}

	struct Span: Decodable, Sendable, Identifiable {
		var id: String { span_id }
		let span_id: String
		let parent_span_id: String?
		let name: String
		let kind: Int
		let start_us: Double
		let end_us: Double?
		let duration_us: Double?
		let status_code: Int
		let status_message: String?
		let attributes: JSONValue?
		let events: JSONValue?
		let role: String?
		let pid: Int?
		let server: String?
		let tool: String?
		let error_type: String?

		var failed: Bool { status_code == 2 }
		var open: Bool { end_us == nil }
		var displayName: String { name.hasPrefix("plugboard.") ? String(name.dropFirst("plugboard.".count)) : name }
		/// Where it ends; a span still running ends where it is now.
		var end: Double { end_us ?? (start_us + (duration_us ?? 0)) }

		/// The kind, as OpenTelemetry's JavaScript API numbers them.
		var kindName: String {
			switch kind {
			case 1: "Server"
			case 2: "Client"
			case 3: "Producer"
			case 4: "Consumer"
			default: "Internal"
			}
		}

		/// The service, as OpenTelemetry names the process a span comes from: the MCP server it
		/// called, the agent bridge (`plug mcp`, which agents run), or Plugboard's daemon.
		var service: String { server ?? (role == "mcp" ? "agent bridge" : "plugboard") }

		/// The name to show: a call to a tool by the tool's name alone (its server says the rest).
		var operation: String {
			server != nil && name.hasPrefix("tools/call ") ? String(name.dropFirst("tools/call ".count)) : displayName
		}
	}

	struct Event: Decodable, Sendable {
		let time_us: Double
		let span_id: String?
		let event_name: String?
		let severity_text: String?
		let attributes: JSONValue?
		let server: String?
	}
}

/// An agent (MCP client) Plugboard can connect: `plug connect --json`.
struct AgentClient: Decodable, Identifiable, Sendable {
	let id: String
	let label: String
	let present: Bool
	let connected: Bool
	/// A desktop app running since before Plugboard was added: it loads Plugboard only after a restart.
	let needsRestart: Bool?
}

struct AgentList: Decodable, Sendable {
	let clients: [AgentClient]
	let command: [String]

	private enum CodingKeys: String, CodingKey { case clients, command }

	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		clients = try container.decode(Lossy<AgentClient>.self, forKey: .clients).items
		command = (try? container.decode([String].self, forKey: .command)) ?? []
	}
}

/// A server found in another agent's config: `plug import --json`.
struct ImportCandidate: Decodable, Identifiable, Sendable {
	var id: String { name }
	let name: String
	/// The name as people write it; older plug commands send none.
	let title: String?
	let kind: String
	let target: String
	let sources: [String]
	let status: String
	let existingName: String?
	let keys: [String]?
}

struct ImportList: Decodable, Sendable {
	let candidates: [ImportCandidate]
	let warnings: [String]?

	private enum CodingKeys: String, CodingKey { case candidates, warnings }

	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		candidates = try container.decode(Lossy<ImportCandidate>.self, forKey: .candidates).items
		warnings = try? container.decodeIfPresent([String].self, forKey: .warnings)
	}
}

// MARK: - Daemon API

/// The daemon's control API at http://127.0.0.1:<port>, with the bearer token from its token file.
/// A tool call waiting for the user's answer (`/api/approvals`).
struct Approval: Decodable, Identifiable, Hashable, Sendable {
	let id: String
	let toolId: String
	let server: String
	let tool: String
	let title: String?
	/// The agent that made the call.
	let client: String
	/// Why it asks, in words for the user.
	let why: String
	let reason: String
	/// The arguments as indented JSON.
	let args: String
	/// The script that made the call, when it came from execute.
	let script: String?
	let destructive: Bool
	/// False for Plugboard's own changes (adding a server, loosening a setting): no "Always Allow".
	let permanent: Bool?
	/// The agent whose own window was asked too; the first answer counts.
	let askedIn: String?
	let createdAt: Double
	let expiresAt: Double

	var expires: Date { Date(timeIntervalSince1970: expiresAt / 1000) }
}

struct ApprovalList: Decodable, Sendable {
	let version: Int
	let pending: [Approval]
	let questions: [Question]
	let learned: [LearnedRule]
	let grants: [Grant]

	private enum CodingKeys: String, CodingKey { case version, pending, questions, learned, grants }

	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		version = try container.decode(Int.self, forKey: .version)
		pending = try container.decode(Lossy<Approval>.self, forKey: .pending).items
		// An older daemon sends none of these.
		questions = (try? container.decodeIfPresent(Lossy<Question>.self, forKey: .questions))?.items ?? []
		learned = (try? container.decodeIfPresent(Lossy<LearnedRule>.self, forKey: .learned))?.items ?? []
		grants = (try? container.decodeIfPresent(Lossy<Grant>.self, forKey: .grants))?.items ?? []
	}
}

/// Something a server can tell Plugboard about as it happens (MCP Events extension).
struct EventTypeInfo: Decodable, Identifiable, Hashable, Sendable {
	let server: String
	let name: String
	let description: String?
	let delivery: [String]
	let inputSchema: JSONValue?

	var id: String { "\(server)\u{0}\(name)" }
	/// Poll or push: Plugboard can follow it. Webhook-only types need an address on the internet.
	var followable: Bool { delivery.contains("poll") || delivery.contains("push") }
	/// Arguments it can't do without: the app's switch follows only types that need none.
	var requiredArguments: [String] {
		if case let .array(items)? = inputSchema?["required"] { return items.compactMap(\.string) }
		return []
	}
}

/// An event type Plugboard follows, with its arguments.
struct EventSubscriptionInfo: Decodable, Identifiable, Hashable, Sendable {
	let id: String
	let server: String
	let name: String
	let arguments: [String: JSONValue]
	let enabled: Bool
	/// Show each event as a notification.
	let notify: Bool
	/// Run the user's server.event command for each event.
	let command: Bool
	/// "user", or the agent that made it.
	let createdBy: String
	let mode: String?
	/// starting, following, retrying, or stopped.
	let status: String
	let error: String?
	let lastEventAt: Double?

	var argumentsText: String {
		arguments.keys.sorted().map { "\($0): \(arguments[$0]?.string ?? "…")" }.joined(separator: ", ")
	}
}

/// One event that came in.
struct InboxEventInfo: Decodable, Identifiable, Hashable, Sendable {
	let seq: Int
	let subscription: String
	let server: String
	let name: String
	let eventId: String
	let timestamp: String
	let data: JSONValue
	let receivedAt: Double
	let gap: Bool

	var id: Int { seq }
	/// The data's first few fields, for a notification.
	var summary: String {
		data.objectKeys.prefix(4).compactMap { key in data[key]?.string.map { "\(key): \($0)" } }.joined(separator: " · ")
	}
}

/// `/api/events`: types, subscriptions, and events after the `seq` asked for.
struct EventFeed: Decodable, Sendable {
	let version: Int
	let lastSeq: Int
	let types: [EventTypeInfo]
	let subscriptions: [EventSubscriptionInfo]
	let events: [InboxEventInfo]

	private enum CodingKeys: String, CodingKey { case version, lastSeq, types, subscriptions, events }

	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		version = try container.decode(Int.self, forKey: .version)
		lastSeq = try container.decode(Int.self, forKey: .lastSeq)
		types = try container.decode(Lossy<EventTypeInfo>.self, forKey: .types).items
		subscriptions = try container.decode(Lossy<EventSubscriptionInfo>.self, forKey: .subscriptions).items
		events = try container.decode(Lossy<InboxEventInfo>.self, forKey: .events).items
	}
}

/// A skill a server publishes (MCP Skills extension): instructions for a task, with files, that agents load.
struct SkillInfo: Decodable, Identifiable, Hashable, Sendable {
	let server: String
	let uri: String
	let name: String
	let description: String
	/// False when the server generates it, so Plugboard can't check its content.
	let verified: Bool
	let files: Int?
	let bytes: Int?
	/// Why Plugboard won't load it.
	let problem: String?

	var id: String { "\(server)\u{0}\(uri)" }
}

/// A tool Plugboard now allows because the user approved it again and again, until they keep or undo it.
struct LearnedRule: Decodable, Identifiable, Hashable, Sendable {
	let toolId: String
	let server: String
	/// The agent whose call was approved the last time.
	let client: String
	let at: Double

	var id: String { toolId }
	var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

/// "Allow for 8 hours": one agent may run one tool until `until`.
struct Grant: Decodable, Identifiable, Hashable, Sendable {
	let client: String
	let toolId: String
	let until: Double

	var id: String { "\(client)\u{0}\(toolId)" }
	var ends: Date { Date(timeIntervalSince1970: until / 1000) }
}

/// A question an upstream server asks the user in the middle of a call (MCP elicitation): fields to
/// fill in (form), or a page to open (url), such as a sign-in or a payment.
struct Question: Decodable, Identifiable, Hashable, Sendable {
	enum Mode: String, Sendable { case form, url }

	let id: String
	let server: String
	/// The agent whose call led to it, and the tool, when known.
	let client: String?
	let toolId: String?
	let mode: Mode
	/// The server's words.
	let message: String
	/// Form mode: the fields, in the server's order.
	let fields: [Field]
	/// URL mode: the page as sent, and the page to open: nil unless it is an http or https link.
	let url: String?
	let link: URL?
	/// The page's host, shown on its own so a lookalike link stands out.
	let host: String?
	/// The agent whose own window was asked too; the first answer counts.
	let askedIn: String?
	let createdAt: Double
	let expiresAt: Double

	var expires: Date { Date(timeIntervalSince1970: expiresAt / 1000) }
	/// The tool's own name, without its server's prefix (linear__create_issue → create_issue).
	var toolName: String? {
		guard let toolId else { return nil }
		return toolId.range(of: "__").map { String(toolId[$0.upperBound...]) } ?? toolId
	}

	private enum CodingKeys: String, CodingKey { case id, server, client, toolId, mode, message, schema, url, host, askedIn, createdAt, expiresAt }

	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		id = try container.decode(String.self, forKey: .id)
		server = try container.decode(String.self, forKey: .server)
		let modeName = try container.decode(String.self, forKey: .mode)
		guard let mode = Mode(rawValue: modeName) else {
			throw DecodingError.dataCorruptedError(forKey: .mode, in: container, debugDescription: "Not a mode the app knows.")
		}
		self.mode = mode
		client = try? container.decodeIfPresent(String.self, forKey: .client)
		toolId = try? container.decodeIfPresent(String.self, forKey: .toolId)
		message = (try? container.decode(String.self, forKey: .message)) ?? ""
		askedIn = try? container.decodeIfPresent(String.self, forKey: .askedIn)
		createdAt = try container.decode(Double.self, forKey: .createdAt)
		expiresAt = try container.decode(Double.self, forKey: .expiresAt)
		switch mode {
		case .form:
			let schema = try? container.decodeIfPresent(JSONValue.self, forKey: .schema)
			// A dictionary forgets the order of the fields; the response's bytes still have it.
			let order = (decoder.userInfo[.rawJSON] as? Data).flatMap {
				JSONOrder.keys(in: $0, at: decoder.codingPath.map(JSONOrder.Step.init) + [.key("schema"), .key("properties")])
			}
			fields = Field.fields(of: schema, order: order)
			url = nil
			link = nil
			host = nil
		case .url:
			let url = try container.decode(String.self, forKey: .url)
			// Only web pages: a file or another app's link is never opened from here.
			let link = URL(string: url).flatMap { $0.scheme.map { ["http", "https"].contains($0.lowercased()) } == true ? $0 : nil }
			self.url = url
			self.link = link
			host = (try? container.decodeIfPresent(String.self, forKey: .host)) ?? link?.host() ?? url
			fields = []
		}
	}

	/// One field of a form, from its JSON Schema property.
	struct Field: Identifiable, Hashable, Sendable {
		enum Kind: Hashable, Sendable {
			/// Free text, with a format hint: email, uri, date, or date-time.
			case text(format: String?)
			case number(integer: Bool)
			case toggle
			/// One of the options.
			case choice([Option])
			/// Any of the options (an array of strings).
			case choices([Option])
		}

		struct Option: Hashable, Sendable {
			let value: String
			let title: String
		}

		var id: String { name }
		let name: String
		let title: String
		let help: String?
		let kind: Kind
		let required: Bool
		let minimum: Double?
		let maximum: Double?
		let minLength: Int?
		let maxLength: Int?
		let defaultValue: JSONValue?

		/// The fields of a flat object schema, in `order` where it is known; the rest by name.
		static func fields(of schema: JSONValue?, order: [String]?) -> [Field] {
			guard case let .object(properties)? = schema?["properties"] else { return [] }
			let required = Set(schema?["required"]?.texts ?? [])
			var names: [String] = []
			var seen = Set<String>()
			for name in (order ?? []) + properties.keys.sorted() where properties[name] != nil && seen.insert(name).inserted {
				names.append(name)
			}
			return names.compactMap { name in properties[name].map { Field(name: name, property: $0, required: required.contains(name)) } }
		}

		init(name: String, property: JSONValue, required: Bool) {
			self.name = name
			self.required = required
			title = property["title"]?.text.flatMap { $0.isEmpty ? nil : $0 } ?? name
			help = property["description"]?.text.flatMap { $0.isEmpty ? nil : $0 }
			minimum = property["minimum"]?.number
			maximum = property["maximum"]?.number
			minLength = property["minLength"]?.number.map { Int(max(0, min($0, 1e9))) }
			maxLength = property["maxLength"]?.number.map { Int(max(0, min($0, 1e9))) }
			defaultValue = property["default"]
			let type = property["type"]?.text
			let options = Self.options(property["enum"], titled: property["oneOf"], names: property["enumNames"])
			if type == "array" {
				let options = Self.options(property["items"]?["enum"], titled: property["items"]?["anyOf"])
				// A list of free text has no control of its own: it reads as text.
				kind = options.isEmpty ? .text(format: nil) : .choices(options)
			} else if !options.isEmpty {
				kind = .choice(options)
			} else {
				switch type {
				case "boolean": kind = .toggle
				case "number": kind = .number(integer: false)
				case "integer": kind = .number(integer: true)
				default: kind = .text(format: property["format"]?.text)
				}
			}
		}

		/// Options from `enum` (with legacy `enumNames` as titles), or from `oneOf`/`anyOf` entries of
		/// `{ const, title }`.
		private static func options(_ values: JSONValue?, titled: JSONValue?, names: JSONValue? = nil) -> [Option] {
			if case let .array(entries)? = titled {
				let options = entries.compactMap { entry in entry["const"]?.string.map { Option(value: $0, title: entry["title"]?.text ?? $0) } }
				if !options.isEmpty { return options }
			}
			guard case let .array(values)? = values else { return [] }
			let titles = names?.texts ?? []
			return values.enumerated().compactMap { index, value in
				value.string.map { Option(value: $0, title: index < titles.count ? titles[index] : $0) }
			}
		}
	}
}

/// What the user typed into a question's form, and what it sends.
struct FormInput: Equatable, Sendable {
	/// Text, numbers, and single choices, as typed or picked ("" for none).
	var text: [String: String] = [:]
	var flags: [String: Bool] = [:]
	var picks: [String: Set<String>] = [:]

	/// Filled with each field's default.
	init(_ fields: [Question.Field]) {
		for field in fields {
			switch field.kind {
			case .toggle:
				flags[field.name] = field.defaultValue == .bool(true)
			case let .choices(options):
				let values = Set(options.map(\.value))
				picks[field.name] = Set((field.defaultValue?.texts ?? []).filter(values.contains))
			case let .choice(options):
				let value = field.defaultValue?.string ?? ""
				text[field.name] = options.contains { $0.value == value } ? value : ""
			case .text, .number:
				text[field.name] = field.defaultValue?.string ?? ""
			}
		}
	}

	/// What is wrong with a field's answer, in a few words; nil when it can be sent.
	func problem(_ field: Question.Field) -> String? {
		let value = (text[field.name] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
		switch field.kind {
		case .toggle:
			return nil
		case let .choices(options):
			let picked = picks[field.name] ?? []
			if field.required && picked.isEmpty { return "Choose at least one" }
			return picked.isSubset(of: options.map(\.value)) ? nil : "Choose from the list"
		case let .choice(options):
			if value.isEmpty { return field.required ? "Required" : nil }
			return options.contains { $0.value == value } ? nil : "Choose from the list"
		case let .number(integer):
			if value.isEmpty { return field.required ? "Required" : nil }
			guard let number = Self.number(value, integer: integer) else { return integer ? "Enter a whole number" : "Enter a number" }
			if let minimum = field.minimum, number < minimum { return "At least \(Self.format(minimum))" }
			if let maximum = field.maximum, number > maximum { return "At most \(Self.format(maximum))" }
			return nil
		case let .text(format):
			if value.isEmpty { return field.required ? "Required" : nil }
			if let minLength = field.minLength, value.count < minLength { return "At least \(plural(minLength, "character"))" }
			if let maxLength = field.maxLength, value.count > maxLength { return "At most \(plural(maxLength, "character"))" }
			return Self.fits(value, format: format) ? nil : Self.formatHint(format)
		}
	}

	/// The answers as the server gets them, or nil while one is missing or wrong. Empty optional
	/// fields are left out.
	func content(_ fields: [Question.Field]) -> [String: FormValue]? {
		var content: [String: FormValue] = [:]
		for field in fields {
			guard problem(field) == nil else { return nil }
			let value = (text[field.name] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
			switch field.kind {
			case .toggle:
				content[field.name] = .bool(flags[field.name] ?? false)
			case let .choices(options):
				let picked = picks[field.name] ?? []
				if !picked.isEmpty { content[field.name] = .strings(options.map(\.value).filter(picked.contains)) }
			case .choice, .text:
				if !value.isEmpty { content[field.name] = .string(value) }
			case let .number(integer):
				guard !value.isEmpty, let number = Self.number(value, integer: integer) else { continue }
				content[field.name] = integer ? .integer(Int(number)) : .number(number)
			}
		}
		return content
	}

	/// A number as typed; for a whole number, only digits (with a sign).
	private static func number(_ text: String, integer: Bool) -> Double? {
		if integer { return Int(text).map(Double.init) }
		return Double(text).flatMap { $0.isFinite ? $0 : nil }
	}

	static func format(_ number: Double) -> String { wholeNumberText(number) ?? String(number) }

	/// Loose checks: enough to catch a slip, not to judge the address.
	private static func fits(_ value: String, format: String?) -> Bool {
		switch format {
		case "email":
			let parts = value.split(separator: "@", omittingEmptySubsequences: false)
			return parts.count == 2 && !parts[0].isEmpty && parts[1].contains(".") && !value.contains(" ")
		case "uri":
			return URL(string: value)?.scheme?.isEmpty == false
		case "date":
			return value.wholeMatch(of: /\d{4}-\d{2}-\d{2}/) != nil
		case "date-time":
			return value.prefixMatch(of: /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/) != nil
		default:
			return true
		}
	}

	private static func formatHint(_ format: String?) -> String {
		switch format {
		case "email": "Enter an email address"
		case "uri": "Enter a full link, like https://…"
		case "date": "Enter a date as YYYY-MM-DD"
		case "date-time": "Enter a date and time as YYYY-MM-DDThh:mm"
		default: "Check this field"
		}
	}
}

/// One form answer as JSON: text, a whole number, a number, a yes or no, or a list of choices.
enum FormValue: Encodable, Hashable, Sendable {
	case string(String)
	case integer(Int)
	case number(Double)
	case bool(Bool)
	case strings([String])

	func encode(to encoder: Encoder) throws {
		var container = encoder.singleValueContainer()
		switch self {
		case let .string(value): try container.encode(value)
		case let .integer(value): try container.encode(value)
		case let .number(value): try container.encode(value)
		case let .bool(value): try container.encode(value)
		case let .strings(value): try container.encode(value)
		}
	}
}

/// The body of an answer to a question: accept (with the form's values), decline, or cancel.
struct QuestionAnswer: Encodable, Sendable {
	let action: String
	let content: [String: FormValue]?
}

extension JSONValue {
	/// Only a string, unlike `string`, which also writes numbers and booleans as text.
	var text: String? {
		if case let .string(value) = self { return value }
		return nil
	}

	var number: Double? {
		if case let .number(value) = self, value.isFinite { return value }
		return nil
	}

	/// A list's items that are text.
	var texts: [String]? {
		if case let .array(items) = self { return items.compactMap(\.string) }
		return nil
	}
}

extension CodingUserInfoKey {
	/// The bytes being decoded, for what needs the order of an object's keys (see `JSONOrder`).
	static let rawJSON = CodingUserInfoKey(rawValue: "plugboard.rawJSON")!
}

/// Decodes `data`, keeping its bytes at hand for `JSONOrder`.
func decodeJSON<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
	let decoder = JSONDecoder()
	decoder.userInfo[.rawJSON] = data
	return try decoder.decode(type, from: data)
}

/// The keys of one object in a JSON text, in the order they are written: decoding into a dictionary
/// loses it, and a form's fields must keep the server's order. Reads only as far as it needs.
enum JSONOrder {
	enum Step: Equatable {
		case key(String)
		case index(Int)

		init(_ key: CodingKey) {
			self = key.intValue.map(Step.index) ?? .key(key.stringValue)
		}
	}

	static func keys(in data: Data, at path: [Step]) -> [String]? {
		data.withUnsafeBytes { raw in
			var reader = Reader(bytes: Array(raw.bindMemory(to: UInt8.self)))
			return reader.keys(at: path[...])
		}
	}

	private struct Reader {
		let bytes: [UInt8]
		var at = 0

		mutating func keys(at path: ArraySlice<Step>) -> [String]? {
			space()
			guard let step = path.first else {
				var names: [String] = []
				return eachKey { key, reader in names.append(key); return reader.skipValue() } ? names : nil
			}
			switch step {
			case let .key(name):
				var found = false
				_ = eachKey { key, reader in
					if key == name { found = true; return false }
					return reader.skipValue()
				}
				return found ? keys(at: path.dropFirst()) : nil
			case let .index(index):
				guard byte == UInt8(ascii: "[") else { return nil }
				at += 1
				for _ in 0..<index {
					space()
					guard skipValue() else { return nil }
					space()
					guard byte == UInt8(ascii: ",") else { return nil }
					at += 1
				}
				return keys(at: path.dropFirst())
			}
		}

		/// Calls `body` with each key of the object here, positioned at its value; `body` skips the value,
		/// or returns false to stop. True when the object ended.
		mutating func eachKey(_ body: (String, inout Reader) -> Bool) -> Bool {
			guard byte == UInt8(ascii: "{") else { return false }
			at += 1
			space()
			if byte == UInt8(ascii: "}") { return true }
			while true {
				space()
				guard let key = string() else { return false }
				space()
				guard byte == UInt8(ascii: ":") else { return false }
				at += 1
				space()
				guard body(key, &self) else { return false }
				space()
				if byte == UInt8(ascii: ",") { at += 1; continue }
				return byte == UInt8(ascii: "}")
			}
		}

		var byte: UInt8? { at < bytes.count ? bytes[at] : nil }

		mutating func space() {
			while let byte, byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09 { at += 1 }
		}

		/// A string, with its escapes read the way JSON reads them.
		mutating func string() -> String? {
			let start = at
			guard skipString() else { return nil }
			let slice = bytes[start..<at]
			if !slice.contains(UInt8(ascii: "\\")) { return String(decoding: slice.dropFirst().dropLast(), as: UTF8.self) }
			return try? JSONDecoder().decode(String.self, from: Data(slice))
		}

		mutating func skipString() -> Bool {
			guard byte == UInt8(ascii: "\"") else { return false }
			at += 1
			while let byte {
				at += 1
				if byte == UInt8(ascii: "\\") { at += 1 } else if byte == UInt8(ascii: "\"") { return true }
			}
			return false
		}

		/// Past one value of any kind.
		mutating func skipValue() -> Bool {
			guard let first = byte else { return false }
			if first == UInt8(ascii: "\"") { return skipString() }
			guard first == UInt8(ascii: "{") || first == UInt8(ascii: "[") else {
				// A number, true, false, or null: up to the next delimiter.
				while let byte, !",}] \n\r\t".utf8.contains(byte) { at += 1 }
				return true
			}
			var depth = 0
			while let byte {
				if byte == UInt8(ascii: "\"") {
					guard skipString() else { return false }
					continue
				}
				at += 1
				if byte == UInt8(ascii: "{") || byte == UInt8(ascii: "[") { depth += 1 }
				else if byte == UInt8(ascii: "}") || byte == UInt8(ascii: "]") {
					depth -= 1
					if depth == 0 { return true }
				}
			}
			return false
		}
	}
}

struct DaemonClient: Sendable {
	let base: URL
	let token: String

	private struct Health: Decodable { let ok: Bool; let proof: String? }

	/// The daemon, if one answers on the configured port and proves it holds the token (an HMAC of a
	/// fresh nonce), as the CLI checks. Otherwise whatever listens there would receive the token.
	static func find() async -> DaemonClient? {
		guard let raw = try? String(contentsOf: Paths.token, encoding: .utf8) else { return nil }
		let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !token.isEmpty, let port = configuredPort(), let base = URL(string: "http://127.0.0.1:\(port)") else { return nil }
		let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
		let url = base.appending(path: "api/health").appending(queryItems: [URLQueryItem(name: "nonce", value: nonce)])
		guard let (data, response) = try? await session.data(for: URLRequest(url: url, timeoutInterval: 1)),
		      (response as? HTTPURLResponse)?.statusCode == 200,
		      let health = try? JSONDecoder().decode(Health.self, from: data),
		      health.ok, health.proof == proof(token: token, nonce: nonce)
		else { return nil }
		return DaemonClient(base: base, token: token)
	}

	static func proof(token: String, nonce: String) -> String {
		let code = HMAC<SHA256>.authenticationCode(for: Data("plugboard-health:\(nonce)".utf8), using: SymmetricKey(data: Data(token.utf8)))
		return code.map { String(format: "%02x", $0) }.joined()
	}

	/// `port` from the JSONC config. The daemon picks one at random the first time it starts and writes
	/// it there, so a config without one means no daemon has run yet.
	static func configuredPort() -> Int? {
		guard let text = try? String(contentsOf: Paths.config, encoding: .utf8),
		      let object = try? JSONSerialization.jsonObject(with: Data(stripJSONC(text).utf8)) as? [String: Any]
		else { return nil }
		return object["port"] as? Int
	}

	var mcpURL: URL { base.appending(path: "mcp") }

	/// `timeout` is longer for long polls, which the daemon holds open until something changes.
	func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], timeout: TimeInterval = 15) async throws -> T {
		try decodeJSON(T.self, from: try await send("GET", path, query: query, body: nil, timeout: timeout))
	}

	func post<T: Decodable>(_ path: String, _ body: [String: String] = [:]) async throws -> T {
		try await post(path, json: body)
	}

	func post<T: Decodable, Body: Encodable>(_ path: String, json body: Body) async throws -> T {
		try JSONDecoder().decode(T.self, from: try await send("POST", path, query: [], body: try JSONEncoder().encode(body)))
	}

	/// Raw bytes, for icons.
	func data(_ path: String, query: [URLQueryItem] = []) async throws -> Data {
		try await send("GET", path, query: query, body: nil)
	}

	/// A name or id as one part of an API path. Everything but ASCII letters, digits, and -._~ is
	/// escaped, "/" and "%" included, so a server named "a b" or "a/b" stays one part.
	static func part(_ value: String) -> String {
		value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? ""
	}

	private static let unreserved = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")

	private func send(_ method: String, _ path: String, query: [URLQueryItem], body: Data?, timeout: TimeInterval? = nil) async throws -> Data {
		// Not appending(path:): it escapes again what `part` already escaped ("a b" became a%2520b).
		guard var parts = URL(string: path, relativeTo: base).flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: true) }) else {
			throw DaemonError(message: "That isn’t a path Plugboard’s API has.")
		}
		// Escaped by hand: URLComponents leaves "+" alone, which the daemon reads as a space.
		if !query.isEmpty { parts.percentEncodedQueryItems = query.map { URLQueryItem(name: Self.part($0.name), value: $0.value.map(Self.part)) } }
		guard let url = parts.url else { throw DaemonError(message: "That isn’t a path Plugboard’s API has.") }
		var request = URLRequest(url: url, timeoutInterval: timeout ?? (method == "POST" ? 60 : 15))
		request.httpMethod = method
		request.httpBody = body
		request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		let (data, response) = try await Self.session.data(for: request)
		let status = (response as? HTTPURLResponse)?.statusCode ?? 0
		guard (200..<300).contains(status) else { throw DaemonError(status: status, body: data) }
		return data
	}

	private static let session = URLSession(configuration: .ephemeral)
}

/// A failed request. The daemon answers errors as `{ "error": "<sentence>", "code": "<reason>" }`;
/// `message` is the sentence, shown as it is, and `code` ("not_found", "bad_request", "unauthorized",
/// "internal", …) is for telling cases apart without reading the words.
struct DaemonError: LocalizedError {
	let message: String
	var code: String?
	var status: Int?
	var errorDescription: String? { message }

	init(message: String, code: String? = nil, status: Int? = nil) {
		self.message = message
		self.code = code
		self.status = status
	}

	init(status: Int, body: Data) {
		struct Body: Decodable {
			let error: String
			let code: String?
		}
		let decoded = try? JSONDecoder().decode(Body.self, from: body)
		self.init(message: decoded?.error ?? "Plugboard answered HTTP \(status).", code: decoded?.code, status: status)
	}
}

/// JSON with comments and trailing commas, as the config allows, turned into plain JSON.
func stripJSONC(_ text: String) -> String {
	var out = ""
	var chars = Array(text)[...]
	var inString = false
	while let char = chars.first {
		chars = chars.dropFirst()
		if inString {
			out.append(char)
			if char == "\\", let next = chars.first { out.append(next); chars = chars.dropFirst() }
			else if char == "\"" { inString = false }
		} else if char == "\"" {
			inString = true
			out.append(char)
		} else if char == "/", chars.first == "/" {
			while let next = chars.first, next != "\n" { chars = chars.dropFirst() }
		} else if char == "/", chars.first == "*" {
			chars = chars.dropFirst()
			while !chars.isEmpty, !(chars.first == "*" && chars.dropFirst().first == "/") { chars = chars.dropFirst() }
			chars = chars.dropFirst(2)
		} else {
			out.append(char)
		}
	}
	return out.replacing(/,(\s*[}\]])/) { $0.output.1 }
}

// MARK: - The plug CLI

struct PlugResult: Sendable {
	let status: Int32
	let stdout: String
	let stderr: String
	/// Set when plug itself never got to answer, so the app can say what solves it (see `PlugFailure`).
	var code: String?
	var ok: Bool { status == 0 }

	enum Code {
		static let missing = "plug_missing"
		static let blocked = "plug_blocked"
		static let damaged = "plug_damaged"
	}

	static let missing = PlugResult(status: -1, stdout: "", stderr: "The plug command isn’t installed. Plugboard’s window shows how to install it.", code: Code.missing)

	/// macOS ended it before it could say anything. A file still marked as a download is one macOS
	/// waits for the person to allow; any other is damaged (a signature that doesn't match its file).
	static func killed(status: Int32, downloaded: Bool) -> PlugResult {
		downloaded
			? PlugResult(status: status, stdout: "", stderr: "macOS stopped the plug command. Allow it in System Settings, under Privacy & Security.", code: Code.blocked)
			: PlugResult(status: status, stdout: "", stderr: "The plug command won’t start. Installing it again usually fixes this.", code: Code.damaged)
	}
	/// What to show when it failed: the error text, without the CLI's leading mark.
	var message: String {
		let text = (stderr.isEmpty ? stdout : stderr).trimmingCharacters(in: .whitespacesAndNewlines)
		return text.hasPrefix("✗ ") ? String(text.dropFirst(2)) : text
	}
}

/// Run the `plug` CLI off the main thread. Colors off; stdin only when `input` is given.
func runPlug(_ arguments: [String], input: String? = nil) async -> PlugResult {
	guard let plug = Paths.plug else { return .missing }
	return await withCheckedContinuation { continuation in
		DispatchQueue.global().async {
			let process = Process()
			process.executableURL = plug
			process.arguments = arguments
			process.environment = ProcessInfo.processInfo.environment.merging(["NO_COLOR": "1"]) { $1 }
			let stdout = Pipe()
			let stderr = Pipe()
			process.standardOutput = stdout
			process.standardError = stderr
			let stdin = Pipe()
			process.standardInput = input == nil ? FileHandle.nullDevice : stdin
			do {
				try process.run()
			} catch {
				continuation.resume(returning: PlugResult(status: -1, stdout: "", stderr: error.localizedDescription, code: PlugResult.Code.damaged))
				return
			}
			if let input {
				stdin.fileHandleForWriting.write(Data(input.utf8))
				try? stdin.fileHandleForWriting.close()
			}
			// Read both pipes at once, so neither fills up and blocks the process.
			let errors = DataBox()
			let group = DispatchGroup()
			group.enter()
			DispatchQueue.global().async {
				errors.data = stderr.fileHandleForReading.readDataToEndOfFile()
				group.leave()
			}
			let outputData = stdout.fileHandleForReading.readDataToEndOfFile()
			group.wait()
			process.waitUntilExit()
			if process.terminationReason == .uncaughtSignal, process.terminationStatus == SIGKILL, outputData.isEmpty, errors.data.isEmpty {
				let downloaded = getxattr(plug.path(percentEncoded: false), "com.apple.quarantine", nil, 0, 0, 0) >= 0
				continuation.resume(returning: .killed(status: process.terminationStatus, downloaded: downloaded))
				return
			}
			continuation.resume(returning: PlugResult(status: process.terminationStatus, stdout: String(decoding: outputData, as: UTF8.self), stderr: String(decoding: errors.data, as: UTF8.self)))
		}
	}
}

/// Filled by one reader thread, read after it finished (the DispatchGroup orders the two).
private final class DataBox: @unchecked Sendable {
	var data = Data()
}

/// The arguments with `--json` added before any "--": what follows "--" is taken as it is (a search
/// like "-x"), flags included.
func withJSONFlag(_ arguments: [String]) -> [String] {
	var arguments = arguments
	arguments.insert("--json", at: arguments.firstIndex(of: "--") ?? arguments.endIndex)
	return arguments
}

/// `plug <arguments> --json`, decoded.
func plugJSON<T: Decodable>(_ arguments: [String], as type: T.Type = T.self) async throws -> T {
	let result = await runPlug(withJSONFlag(arguments))
	guard result.ok else { throw DaemonError(message: result.message, code: result.code) }
	return try JSONDecoder().decode(T.self, from: Data(result.stdout.utf8))
}
