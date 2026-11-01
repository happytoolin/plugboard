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
	let name: String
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
	let toolsOff: Int?

	struct Era: Decodable, Hashable, Sendable {
		let era: String
		let protocolVersion: String
	}

	/// Needs something from the user before it can be used.
	var needsUser: Bool { enabled && usable == false }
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
	let traceId: String?
	/// Worked out once, when read, not on every redraw: a script can be megabytes and make
	/// thousands of calls.
	let summary: String
	let lines: Int
	let failedCalls: Int
	let callGroups: [CallGroup]
	/// The line under the run on the Activity timeline (see `detail(of:)`).
	let timelineDetail: String?

	struct Call: Decodable, Sendable, Equatable {
		/// The tool id, for example linear__list_issues.
		let id: String
		let ok: Bool
		let ms: Double
	}

	/// One tool's calls in a run: the run at a glance.
	struct CallGroup: Sendable, Equatable {
		let tool: String
		let count: Int
		let failed: Int
	}

	var date: Date { Date(timeIntervalSince1970: startedAt.isFinite ? startedAt / 1000 : 0) }

	private enum CodingKeys: String, CodingKey { case id, kind, client, code, ok, error, calls, startedAt, durationMs, outputPreview, traceId }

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
		traceId = try? container.decodeIfPresent(String.self, forKey: .traceId)
		summary = Self.summary(of: code, kind: kind)
		lines = code.utf8.reduce(1) { $1 == 10 ? $0 + 1 : $0 }
		failedCalls = calls.reduce(0) { $1.ok ? $0 : $0 + 1 }
		callGroups = Self.groups(calls)
		timelineDetail = Self.detail(error: error, failedCalls: failedCalls, calls: calls.count, kind: kind, code: code, summary: summary, callGroups: callGroups)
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
	let createdAt: Double
	let expiresAt: Double

	var expires: Date { Date(timeIntervalSince1970: expiresAt / 1000) }
}

struct ApprovalList: Decodable, Sendable {
	let version: Int
	let pending: [Approval]

	private enum CodingKeys: String, CodingKey { case version, pending }

	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		version = try container.decode(Int.self, forKey: .version)
		pending = try container.decode(Lossy<Approval>.self, forKey: .pending).items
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
		try JSONDecoder().decode(T.self, from: try await send("GET", path, query: query, body: nil, timeout: timeout))
	}

	func post<T: Decodable>(_ path: String, _ body: [String: String] = [:]) async throws -> T {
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
	var ok: Bool { status == 0 }
	/// What to show when it failed: the error text, without the CLI's leading mark.
	var message: String {
		let text = (stderr.isEmpty ? stdout : stderr).trimmingCharacters(in: .whitespacesAndNewlines)
		return text.hasPrefix("✗ ") ? String(text.dropFirst(2)) : text
	}
}

/// Run the `plug` CLI off the main thread. Colors off; stdin only when `input` is given.
func runPlug(_ arguments: [String], input: String? = nil) async -> PlugResult {
	guard let plug = Paths.plug else { return PlugResult(status: -1, stdout: "", stderr: "The plug command was not found. Install it with: cd daemon && bun run install-local") }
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
				continuation.resume(returning: PlugResult(status: -1, stdout: "", stderr: error.localizedDescription))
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
	guard result.ok else { throw DaemonError(message: result.message) }
	return try JSONDecoder().decode(T.self, from: Data(result.stdout.utf8))
}
