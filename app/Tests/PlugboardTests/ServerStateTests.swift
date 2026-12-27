import Foundation
import Testing
@testable import Plugboard

@Suite("What a server's state says")
struct ServerStateTests {
	/// A server as `/api/status` sends it.
	static func server(_ status: String, name: String = "datadog", title: String = "Datadog", tools: Int = 0, toolsOff: Int = 0, message: String? = nil, usable: Bool? = nil, secrets: [String] = [], command: String? = nil, detail: String? = nil) throws -> Server {
		var object: [String: Any] = [
			"name": name, "title": title, "kind": command == nil ? "http" : "stdio", "enabled": status != "disabled", "readOnly": false, "tools": tools, "toolsOff": toolsOff,
			"status": status, "usable": usable ?? ["connected", "ready", "not-loaded"].contains(status), "missingSecrets": secrets, "url": "https://mcp.example.com/mcp",
		]
		if let message { object["message"] = message }
		if let command { object["command"] = command }
		if let detail { object["health"] = ["state": "error", "detail": detail, "since": 1] }
		return try JSONDecoder().decode(Server.self, from: JSONSerialization.data(withJSONObject: object))
	}

	static func agent(_ id: String, connected: Bool, restart: Bool = false) throws -> AgentClient {
		try JSONDecoder().decode(AgentClient.self, from: JSONSerialization.data(withJSONObject: ["id": id, "label": id.capitalized, "present": true, "connected": connected, "needsRestart": restart]))
	}

	@Test func `groups servers by who has to act`() throws {
		for status in ["needs-auth", "auth-expired", "needs-secret", "error"] { #expect(try Self.server(status).group == .needsYou) }
		for status in ["connected", "ready"] { #expect(try Self.server(status).group == .ready) }
		#expect(try Self.server("disabled").group == .off)
		// Loading waits for no one, whatever an older daemon says about "usable".
		#expect(try Self.server("not-loaded").group == .connecting)
		#expect(try Self.server("not-loaded", usable: false).group == .connecting)
		#expect(try Self.server("not-loaded", usable: false).needsUser == false)
	}

	@Test func `counts the tools agents can use`() throws {
		#expect(try Self.server("connected", tools: 51).toolsText == "51 tools")
		#expect(try Self.server("connected", tools: 51, toolsOff: 2).toolsText == "49 of 51 tools on")
		#expect(try Self.server("connected").toolsText == nil)
	}

	/// Messages as daemon/src/upstream/connection.ts and packages/mcp write them.
	@Test(arguments: [
		("datadog answered HTTP 404 (not found). Its reply is in Plugboard's log, for the user.", "Address not found (404)", true),
		("MCP HTTP request failed with status 410", "Address not found (410)", true),
		("getaddrinfo ENOTFOUND mcp.exmaple.com", "Address not found", true),
		("datadog answered HTTP 403 (forbidden). Its reply is in Plugboard's log, for the user.", "Access refused (403)", false),
		("datadog answered HTTP 429 (too many requests: wait before trying again). Its reply is in Plugboard's log, for the user.", "Too many requests (429)", false),
		("datadog answered HTTP 503 (a server error). Its reply is in Plugboard's log, for the user.", "Server problem (503)", false),
		("the server exited with code 1 while starting. Its output is in the server's details, for the user.", "Stopped while starting", false),
		("MCP request timed out after 60000ms", "Didn’t answer in time", false),
		("ECONNREFUSED: Unable to connect. Is the computer able to access the url?", "Can’t connect", false),
		("its tool list failed: Method not found", "Couldn’t list its tools", false),
		("something new", "Can’t connect", false),
	])
	func `says why a connection failed, and offers another address only when that can help`(message: String, title: String, address: Bool) throws {
		let server = try Self.server("error", message: message)
		let trouble = try #require(server.trouble)
		#expect(trouble.title == title)
		#expect(trouble.address == address)
		#expect(server.statusText == title)
		// Written for a person: one sentence end, and nothing addressed to agents.
		#expect(trouble.detail.hasSuffix(".") && !trouble.detail.hasSuffix(".."))
		#expect(!trouble.detail.contains("for the user"))
	}

	@Test func `takes the new address from a server that moved`() throws {
		let message = "MCP server moved to https://mcp.example.net/v2/mcp (HTTP 308). Plugboard doesn't follow a server to another site with your credentials: change the server's URL to the new address."
		let trouble = try #require(try Self.server("error", message: message).trouble)
		#expect(trouble.movedTo == "https://mcp.example.net/v2/mcp" && trouble.address)
		#expect(try Self.server("connected").trouble == nil)
	}

	@Test func `names the command that is missing`() throws {
		let trouble = try #require(try Self.server("error", message: "spawn uvx ENOENT", command: "uvx some-server").trouble)
		#expect(trouble.title == "Command not found" && trouble.detail.contains("“uvx”"))
	}

	@Test @MainActor func `shows a failed server's output line by line`() throws {
		#expect(try ServerDetailView.output(of: Self.server("error", command: "npx x", detail: "stderr: Error: no database | at start")) == "Error: no database\nat start")
		#expect(try ServerDetailView.output(of: Self.server("error", detail: "reply: {\"error\":\"gone\"}")) == "{\"error\":\"gone\"}")
		#expect(try ServerDetailView.output(of: Self.server("error")) == nil)
	}

	/// The Tools section, for each status, without tools and with the ones known from before.
	@Test(arguments: [
		("needs-auth", "Sign in to see its tools.", "Agents can’t use these until you sign in."),
		("auth-expired", "Sign in again to see its tools.", "Agents can’t use these until you sign in again."),
		("needs-secret", "Set API_KEY and API_SECRET to see its tools.", "Agents can’t use these until you set API_KEY and API_SECRET."),
		("error", "Its tools show here once it connects.", "Agents can’t use these until it connects again."),
		("disabled", "Turn on Datadog to load its tools.", "Agents can’t use these while Datadog is off."),
	])
	func `the tools note is true for its status`(status: String, none: String, some: String) throws {
		let secrets = ["API_KEY", "API_SECRET"]
		#expect(try ToolsNote(Self.server(status, secrets: secrets), listed: 0) == .note(none))
		#expect(try ToolsNote(Self.server(status, tools: 14, secrets: secrets), listed: 14) == .note(some))
		// Nothing known and Plugboard not asked yet: the reason, never "Loading".
		#expect(try ToolsNote(Self.server(status, secrets: secrets), listed: nil) == .note(none))
	}

	@Test func `says loading only while something loads`() throws {
		#expect(try ToolsNote(Self.server("connected", tools: 19), listed: nil) == .loading("Loading 19 tools…"))
		#expect(try ToolsNote(Self.server("not-loaded"), listed: 0) == .loading("Asking Datadog for its tools…"))
		#expect(try ToolsNote(Self.server("connected", tools: 19), listed: 19) == nil)
		#expect(try ToolsNote(Self.server("connected"), listed: 0) == .note("Datadog has no tools."))
		#expect(try ToolsNote(Self.server("needs-auth"), listed: 0, signingIn: true) == .note("Its tools show here once you finish signing in."))
	}

	@Test func `ends a sentence once`() {
		#expect(ServerTrouble.sentence("it lists NOTES.md twice") == "It lists NOTES.md twice.")
		#expect(ServerTrouble.sentence("The server didn’t answer in time.", capital: false) == "The server didn’t answer in time.")
		#expect(ServerTrouble.sentence("  ") == "")
	}

	@Test @MainActor func `hints at a secret's form without repeating its name`() {
		#expect(SecretSheet.example("DATABASE_URL").hasPrefix("postgres://"))
		#expect(SecretSheet.example("GITHUB_TOKEN") == "Paste the token")
		#expect(SecretSheet.example("linear-api-key") == "Paste the key")
		#expect(SecretSheet.example("OTHER") == "Paste the value")
	}
}
