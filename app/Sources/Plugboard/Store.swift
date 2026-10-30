import AppKit
import Observation

/// The sections of the main window.
enum Page: String, CaseIterable, Identifiable {
	case servers = "Servers"
	case activity = "Activity"
	case agents = "Agents"
	var id: Self { self }
	var symbol: String {
		switch self {
		case .servers: "server.rack"
		case .activity: "waveform.path.ecg"
		case .agents: "sparkles"
		}
	}
}

/// Everything the windows and the menu show, kept fresh by polling the daemon. One instance for the app.
@MainActor @Observable
final class Store {
	static let shared = Store()

	enum DaemonState: Equatable {
		case checking
		case offline
		case online(version: String)
	}

	private(set) var daemon: DaemonState = .checking
	private(set) var servers: [Server] = []
	private(set) var activity: [Execution] = []
	private(set) var agents: [AgentClient] = []
	/// The stdio command agents run to reach Plugboard (from `plug connect`).
	private(set) var agentCommand: [String] = []
	/// Server icons from the daemon, by server name.
	private(set) var icons: [String: NSImage] = [:]
	/// Loaded traces, by trace id.
	private(set) var traces: [String: Trace] = [:]
	/// Servers with a browser sign-in in progress.
	private(set) var signingIn: Set<String> = []
	private(set) var refreshing = false
	private(set) var startingDaemon = false
	private(set) var busyAgents: Set<String> = []
	/// The last action that failed, shown once.
	var alert: String?
	/// Where the window is: the sidebar selection, and a server to point at (after a sign-in).
	var section: Page? = ProcessInfo.processInfo.environment["PLUGBOARD_SECTION"].flatMap { Page(rawValue: $0.capitalized) } ?? .servers
	var highlighted: String?

	private var client: DaemonClient?
	private var loop: Task<Void, Never>?
	private var iconsAsked: Set<String> = []

	var endpoint: URL? { client?.mcpURL }
	var enabledServers: [Server] { servers.filter(\.enabled) }
	var needsUser: [Server] { servers.filter(\.needsUser) }
	var readyServers: [Server] { servers.filter { $0.enabled && $0.usable == true } }
	var connectedAgents: [AgentClient] { agents.filter(\.connected) }

	func start() {
		guard loop == nil else { return }
		loop = Task {
			await loadAgents()
			while !Task.isCancelled {
				await update()
				try? await Task.sleep(for: .seconds(signingIn.isEmpty ? 5 : 1))
			}
		}
	}

	func update() async {
		if client == nil { client = await DaemonClient.find() }
		guard let client else {
			daemon = .offline
			return
		}
		do {
			let status: DaemonStatus = try await client.get("api/status")
			servers = status.servers
			activity = try await client.get("api/log", query: [URLQueryItem(name: "limit", value: "50")])
			daemon = .online(version: status.version)
			for server in servers where !iconsAsked.contains(server.name) {
				iconsAsked.insert(server.name)
				Task { await loadIcon(server.name) }
			}
		} catch {
			// Stopped, or restarted with a new token: find it again next time.
			self.client = nil
			daemon = .offline
		}
	}

	private func loadIcon(_ name: String) async {
		guard let client, let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else { return }
		if let data = try? await client.data("api/icons/\(encoded)"), let image = NSImage(data: data) {
			icons[name] = image
		}
	}

	func refresh() async {
		guard let client, !refreshing else { return }
		refreshing = true
		defer { refreshing = false }
		do {
			let _: [RefreshOutcome] = try await client.post("api/refresh")
		} catch {
			alert = error.localizedDescription
		}
		// Servers that had no icon may have one now (a new sign-in, a server back up).
		iconsAsked = Set(icons.keys)
		await update()
		await loadAgents()
	}

	func loadTrace(_ id: String) async {
		guard traces[id] == nil, let client else { return }
		if let trace: Trace = try? await client.get("api/traces/\(id)") { traces[id] = trace }
	}

	// MARK: Sign-in, secrets, servers

	/// Opens Plugboard's own page for the sign-in, which says where it goes, then waits for the result.
	func signIn(_ server: String) async {
		guard let client, !signingIn.contains(server) else { return }
		signingIn.insert(server)
		defer { signingIn.remove(server) }
		do {
			let start: SignInStart = try await client.post("api/auth/start", ["server": server])
			guard let url = URL(string: start.startUrl ?? start.authorizationUrl) else { throw DaemonError(message: "The daemon returned no sign-in page") }
			NSWorkspace.shared.open(url)
			let deadline = Date.now.addingTimeInterval(10 * 60)
			while Date.now < deadline {
				try await Task.sleep(for: .seconds(1))
				let flow: SignInFlow = try await client.get("api/auth/flows/\(start.flowId)")
				if flow.status == "done" { break }
				// Cancelled on the page or failed: the page already said why.
				if flow.status == "error" { break }
			}
		} catch is CancellationError {
		} catch {
			alert = error.localizedDescription
		}
		iconsAsked.remove(server)
		await update()
	}

	/// Saves through `plug secret set`, which also reconnects the servers that use the secret.
	func setSecret(_ name: String, value: String) async {
		let result = await runPlug(["secret", "set", name], input: value)
		if !result.ok { alert = result.message }
		await update()
	}

	/// `plug add …`; returns the CLI's message when it failed.
	func addServer(_ arguments: [String]) async -> String? {
		let result = await runPlug(["add"] + arguments)
		await update()
		return result.ok ? nil : result.message
	}

	func removeServer(_ name: String) async {
		let result = await runPlug(["rm", name])
		if !result.ok { alert = result.message }
		await update()
	}

	func startDaemon() async {
		startingDaemon = true
		defer { startingDaemon = false }
		let installed = FileManager.default.fileExists(atPath: Paths.launchAgent.path(percentEncoded: false))
		let result = await runPlug(["daemon", installed ? "start" : "install"])
		if !result.ok { alert = result.message }
		client = nil
		await update()
	}

	// MARK: Agents and import

	func loadAgents() async {
		if let list = try? await plugJSON(["connect"], as: AgentList.self) {
			agents = list.clients
			agentCommand = list.command
		}
	}

	func setAgent(_ id: String, connected: Bool) async {
		busyAgents.insert(id)
		defer { busyAgents.remove(id) }
		let result = await runPlug(["connect", id] + (connected ? [] : ["--undo"]))
		if !result.ok { alert = result.message }
		await loadAgents()
	}

	func importCandidates() async throws -> ImportList {
		try await plugJSON(["import"], as: ImportList.self)
	}

	/// `plug import <names>`; returns the CLI's message when it failed.
	func importServers(_ names: [String]) async -> String? {
		let result = await runPlug(["import"] + names)
		await update()
		return result.ok ? nil : result.message
	}

	/// plugboard://servers/<name>, from the sign-in result page.
	func open(_ url: URL) {
		guard url.scheme == "plugboard" else { return }
		if url.host() == "servers" {
			section = .servers
			highlighted = url.pathComponents.dropFirst().first
		} else if url.host() == "activity" {
			section = .activity
		}
		Task { await update() }
	}

	private struct RefreshOutcome: Decodable { let server: String }
	private struct SignInStart: Decodable { let flowId: String; let startUrl: String?; let authorizationUrl: String }
	private struct SignInFlow: Decodable { let status: String; let error: String? }
}

/// How a server's status reads and looks.
extension Server {
	var statusText: String {
		switch status {
		case "connected": "Connected"
		case "ready": "Ready"
		case "not-loaded": "Loading tools"
		case "needs-auth": "Needs sign-in"
		case "auth-expired": "Sign-in expired"
		case "needs-secret": "Needs a secret"
		case "error": "Error"
		case "disabled": "Off"
		default: "Unknown"
		}
	}

	var statusColor: NSColor {
		switch status {
		case "connected", "ready": .systemGreen
		case "needs-auth", "auth-expired", "needs-secret": .systemOrange
		case "error": .systemRed
		default: .tertiaryLabelColor
		}
	}

	/// One line under the name: the user's note, else what is wrong, else what kind of server it is.
	var subtitle: String {
		if let note, !note.isEmpty { return note }
		if let message, needsUser { return message.prefix(1).uppercased() + message.dropFirst() }
		return kind == "stdio" ? "Local server" : "Remote server"
	}
}
