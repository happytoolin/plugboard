import AppKit
import Observation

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
	/// Servers with a browser sign-in in progress.
	private(set) var signingIn: Set<String> = []
	private(set) var refreshing = false
	private(set) var startingDaemon = false
	/// The last action that failed, shown once.
	var alert: String?

	private var client: DaemonClient?
	private var loop: Task<Void, Never>?

	var endpoint: URL? { client?.mcpURL }
	var enabledServers: [Server] { servers.filter(\.enabled) }
	var needsUser: [Server] { servers.filter(\.needsUser) }
	var readyCount: Int { servers.filter { $0.enabled && $0.usable == true }.count }

	func start() {
		guard loop == nil else { return }
		loop = Task {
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
		} catch {
			// Stopped, or restarted with a new token: find it again next time.
			self.client = nil
			daemon = .offline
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
		await update()
	}

	/// The daemon's OAuth flow: open the provider's page, then wait for the callback to finish.
	func signIn(_ server: String) async {
		guard let client, !signingIn.contains(server) else { return }
		signingIn.insert(server)
		defer { signingIn.remove(server) }
		do {
			let start: SignInStart = try await client.post("api/auth/start", ["server": server])
			guard let url = URL(string: start.authorizationUrl) else { throw DaemonError(message: "The daemon returned no sign-in page") }
			NSWorkspace.shared.open(url)
			let deadline = Date.now.addingTimeInterval(5 * 60)
			while Date.now < deadline {
				try await Task.sleep(for: .seconds(1))
				let flow: SignInFlow = try await client.get("api/auth/flows/\(start.flowId)")
				if flow.status == "done" { break }
				if flow.status == "error" { throw DaemonError(message: "Sign-in to \(server) failed: \(flow.error ?? "unknown error")") }
			}
		} catch is CancellationError {
		} catch {
			alert = error.localizedDescription
		}
		await update()
	}

	/// Saves through `plug secret set`, which also reconnects the servers that use the secret.
	func setSecret(_ name: String, value: String) async {
		let result = await runPlug(["secret", "set", name], input: value)
		if result.status != 0 { alert = result.output.isEmpty ? "Could not save \(name)" : result.output }
		await update()
	}

	func startDaemon() async {
		startingDaemon = true
		defer { startingDaemon = false }
		let installed = FileManager.default.fileExists(atPath: Paths.launchAgent.path(percentEncoded: false))
		let result = await runPlug(["daemon", installed ? "start" : "install"])
		if result.status != 0 { alert = result.output }
		client = nil
		await update()
	}

	private struct RefreshOutcome: Decodable { let server: String }
	private struct SignInStart: Decodable { let flowId: String; let authorizationUrl: String }
	private struct SignInFlow: Decodable { let status: String; let error: String? }
}

/// How a server's status reads and looks.
extension Server {
	var statusText: String {
		switch status {
		case "connected": "Connected"
		case "ready": tools.map { "\($0) tools" } ?? "Ready"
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
}
