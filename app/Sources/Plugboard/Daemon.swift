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

	/// The `plug` CLI, for what the API does not cover (starting the daemon, setting secrets).
	static var plug: URL? {
		[home.appending(path: ".local/bin/plug"), URL(filePath: "/opt/homebrew/bin/plug"), URL(filePath: "/usr/local/bin/plug")]
			.first { FileManager.default.isExecutableFile(atPath: $0.path(percentEncoded: false)) }
	}
}

struct DaemonStatus: Decodable, Sendable {
	let version: String
	let servers: [Server]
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

	struct Era: Decodable, Hashable, Sendable {
		let era: String
		let protocolVersion: String
	}

	/// Needs something from the user before it can be used.
	var needsUser: Bool { enabled && usable == false }
	var canSignIn: Bool { status == "needs-auth" || status == "auth-expired" }
}

struct Execution: Decodable, Identifiable, Sendable {
	let id: String
	let kind: String
	let client: String
	let code: String
	let ok: Bool
	let error: String?
	let calls: [Call]
	let startedAt: Double
	let durationMs: Double
	let traceId: String?

	struct Call: Decodable, Sendable {
		let ok: Bool
	}

	var date: Date { Date(timeIntervalSince1970: startedAt / 1000) }
	/// The script's first meaningful line.
	var summary: String {
		code.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty && !$0.hasPrefix("// @options") } ?? kind
	}
}

/// The daemon's control API at http://127.0.0.1:<port>, with the bearer token from its token file.
struct DaemonClient: Sendable {
	let base: URL
	let token: String

	private struct Health: Decodable { let ok: Bool; let proof: String? }

	/// The daemon, if one answers on the configured port and proves it holds the token (an HMAC of a
	/// fresh nonce), as the CLI checks. Otherwise whatever listens there would receive the token.
	static func find() async -> DaemonClient? {
		guard let raw = try? String(contentsOf: Paths.token, encoding: .utf8) else { return nil }
		let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !token.isEmpty, let base = URL(string: "http://127.0.0.1:\(configuredPort())") else { return nil }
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

	/// `port` from the JSONC config, or the default.
	static func configuredPort() -> Int {
		guard let text = try? String(contentsOf: Paths.config, encoding: .utf8),
		      let object = try? JSONSerialization.jsonObject(with: Data(stripJSONC(text).utf8)) as? [String: Any],
		      let port = object["port"] as? Int
		else { return 4777 }
		return port
	}

	var mcpURL: URL { base.appending(path: "mcp") }

	func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
		try await send("GET", path, query: query, body: nil)
	}

	func post<T: Decodable>(_ path: String, _ body: [String: String] = [:]) async throws -> T {
		try await send("POST", path, query: [], body: try JSONEncoder().encode(body))
	}

	private func send<T: Decodable>(_ method: String, _ path: String, query: [URLQueryItem], body: Data?) async throws -> T {
		var url = base.appending(path: path)
		if !query.isEmpty { url = url.appending(queryItems: query) }
		var request = URLRequest(url: url, timeoutInterval: method == "POST" ? 60 : 5)
		request.httpMethod = method
		request.httpBody = body
		request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		let (data, response) = try await Self.session.data(for: request)
		guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
			let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
			throw DaemonError(message: message ?? "The daemon answered HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)")
		}
		return try JSONDecoder().decode(T.self, from: data)
	}

	private static let session = URLSession(configuration: .ephemeral)
}

struct DaemonError: LocalizedError {
	let message: String
	var errorDescription: String? { message }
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

/// Run the `plug` CLI and collect its output (stdout and stderr), off the main thread.
func runPlug(_ arguments: [String], input: String? = nil) async -> (status: Int32, output: String) {
	guard let plug = Paths.plug else { return (-1, "The plug command was not found. Install it with: cd daemon && bun run install-local") }
	return await withCheckedContinuation { continuation in
		DispatchQueue.global().async {
			let process = Process()
			process.executableURL = plug
			process.arguments = arguments
			process.environment = ProcessInfo.processInfo.environment.merging(["NO_COLOR": "1"]) { $1 }
			let output = Pipe()
			process.standardOutput = output
			process.standardError = output
			let stdin = Pipe()
			process.standardInput = input == nil ? FileHandle.nullDevice : stdin
			do {
				try process.run()
			} catch {
				continuation.resume(returning: (-1, error.localizedDescription))
				return
			}
			if let input {
				stdin.fileHandleForWriting.write(Data(input.utf8))
				try? stdin.fileHandleForWriting.close()
			}
			let data = output.fileHandleForReading.readDataToEndOfFile()
			process.waitUntilExit()
			continuation.resume(returning: (process.terminationStatus, String(decoding: data, as: UTF8.self)))
		}
	}
}
