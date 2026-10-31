import AppKit
import Observation
import SwiftUI

/// The sections of the main window.
enum Page: String, CaseIterable, Identifiable {
	case servers = "Servers"
	case activity = "Activity"
	case agents = "Agents"
	case discover = "Discover"
	var id: Self { self }
	var symbol: String {
		switch self {
		case .servers: "server.rack"
		case .activity: "waveform.path.ecg"
		case .agents: "sparkles"
		case .discover: "safari"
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
	/// Icons for registry entries, by the URL they were loaded from.
	private(set) var siteIcons: [String: NSImage] = [:]
	private var siteIconsAsked: Set<String> = []
	/// Loaded traces, by trace id.
	private(set) var traces: [String: Trace] = [:]
	/// Each server's tools, loaded when its page opens.
	private(set) var tools: [String: [ToolInfo]] = [:]
	/// Each server's safety review, loaded with its tools.
	private(set) var reviews: [String: ServerReview] = [:]
	/// The policy for tools no rule names: auto, allow, ask, or deny.
	private(set) var policyDefault = "auto"
	/// Servers with a browser sign-in in progress.
	private(set) var signingIn: Set<String> = []
	private(set) var refreshing = false
	private(set) var startingDaemon = false
	private(set) var busyAgents: Set<String> = []
	/// Tool calls waiting for the user's answer, oldest first (long-polled from the daemon).
	private(set) var approvals: [Approval] = []
	/// The last action that failed, shown once.
	var alert: String?
	/// Where the window is: the sidebar selection, and a server to point at (after a sign-in).
	var section: Page? = ProcessInfo.processInfo.environment["PLUGBOARD_SECTION"].flatMap { Page(rawValue: $0.capitalized) } ?? .servers
	/// A server row to point at for a moment (after a sign-in, or picked in the menu bar).
	private(set) var highlighted: String?
	/// The server page open on top of the list, if any (PLUGBOARD_SERVER opens one at launch).
	var serverPath: [String] = ProcessInfo.processInfo.environment["PLUGBOARD_SERVER"].map { [$0] } ?? []

	private var client: DaemonClient?
	private var loop: Task<Void, Never>?
	private var approvalsLoop: Task<Void, Never>?
	private var approvalsVersion: Int?
	private var announced: Set<String> = []
	private var iconsAsked: Set<String> = []

	var endpoint: URL? { client?.mcpURL }
	/// The daemon's token, for the "connect by URL" details the user copies.
	var agentToken: String? { client?.token }
	var enabledServers: [Server] { servers.filter(\.enabled) }
	var needsUser: [Server] { servers.filter(\.needsUser) }
	var readyServers: [Server] { servers.filter { $0.enabled && $0.usable == true } }
	var connectedAgents: [AgentClient] { agents.filter(\.connected) }

	func start() {
		guard loop == nil else { return }
		Notifier.setUp()
		approvalsLoop = Task { await watchApprovals() }
		// PLUGBOARD_DEMO_APPROVAL shows a sample request (for snapshots of the panel).
		if ProcessInfo.processInfo.environment["PLUGBOARD_DEMO_APPROVAL"] != nil { approvals = [Approval.demo]; ApprovalPanel.shared.show() }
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
			// A server that changes group (signed in, turned off) moves there instead of jumping.
			if servers.isEmpty || servers == status.servers {
				servers = status.servers
			} else {
				withAnimation(Motion.standard) { servers = status.servers }
			}
			if let policy = status.policy { policyDefault = policy.level }
			let runs: [Execution] = try await client.get("api/log", query: [URLQueryItem(name: "limit", value: "50")])
			if let newest = runs.first, !activity.isEmpty, newest.id != activity.first?.id {
				withAnimation(Motion.standard) { activity = runs }
			} else {
				activity = runs
			}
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

	/// A registry entry's icon: its own icon URL when it has one, else its site's icon via the daemon.
	func loadSiteIcon(icon: String?, site: String?) async {
		let key = icon ?? site ?? ""
		guard !key.isEmpty, !siteIconsAsked.contains(key) else { return }
		siteIconsAsked.insert(key)
		if let icon, let url = URL(string: icon), url.scheme == "https",
		   let (data, response) = try? await URLSession.shared.data(from: url),
		   (response as? HTTPURLResponse)?.statusCode == 200, data.count < 1_000_000, let image = NSImage(data: data) {
			siteIcons[key] = image
			return
		}
		if let site, let client, let data = try? await client.data("api/site-icon", query: [URLQueryItem(name: "url", value: site)]), let image = NSImage(data: data) {
			siteIcons[key] = image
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

	// MARK: Turning things on and off

	func loadTools(_ server: String) async {
		guard let client else { return }
		let query = [URLQueryItem(name: "server", value: server)]
		if let list: [ToolInfo] = try? await client.get("api/tools", query: query) {
			tools[server] = list
		}
		if let review: ServerReview = try? await client.get("api/review", query: query) {
			reviews[server] = review
		}
	}

	/// Apply review suggestions (all, or the ones named). Each only makes a tool stricter.
	func applySuggestions(_ server: String, ids: [String] = []) async {
		await change(["review", server, "--apply"] + ids, tools: server)
	}

	func setEnabled(_ server: String, _ on: Bool) async {
		await change([on ? "enable" : "disable", server], tools: server)
	}

	func setReadOnly(_ server: String, _ on: Bool) async {
		await change(["edit", server, on ? "--read-only" : "--writable"], tools: server)
	}

	func setNote(_ server: String, _ note: String) async {
		let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
		await change(trimmed.isEmpty ? ["edit", server, "--no-note"] : ["edit", server, "--note", trimmed], tools: nil)
	}

	/// One tool, or several ids and patterns (server__delete_*), on or off.
	func setTools(_ ids: [String], server: String, on: Bool) async {
		// Flip the switches at once; the reload below confirms or corrects them.
		if var list = tools[server] {
			for index in list.indices where ids.contains(list[index].id) { list[index].on = on }
			tools[server] = list
		}
		await change(["tools", on ? "on" : "off"] + ids, tools: server)
	}

	/// A rule for exactly this tool, or nil to remove it and fall back to the default.
	func setPolicy(_ tool: ToolInfo, server: String, level: String?) async {
		if let level {
			await change(["policy", "set", tool.id, level], tools: server)
		} else if tool.rule != nil {
			await change(["policy", "rm", tool.id], tools: server)
		}
	}

	func setDefaultPolicy(_ level: String) async {
		await change(["policy", "default", level], tools: nil)
		for server in tools.keys { await loadTools(server) }
	}

	/// Run a `plug` command that edits the config, then read the result back from the daemon,
	/// which reloads the file a moment after it changes.
	private func change(_ arguments: [String], tools server: String?) async {
		let result = await runPlug(arguments)
		if !result.ok { alert = result.message }
		try? await Task.sleep(for: .milliseconds(450))
		await update()
		if let server { await loadTools(server) }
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

	/// Quit a desktop agent politely and open it again, so it reads its config and loads Plugboard.
	func restartAgent(_ agent: AgentClient) async {
		guard let bundle = AgentIcon.bundles[agent.id],
		      let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { return }
		busyAgents.insert(agent.id)
		defer { busyAgents.remove(agent.id) }
		for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundle) { app.terminate() }
		for _ in 0..<40 where !NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty {
			try? await Task.sleep(for: .milliseconds(250))
		}
		_ = try? await NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
		try? await Task.sleep(for: .seconds(1))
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

	// MARK: Approvals

	/// Waits on the daemon's long poll, so a request shows up the moment an agent makes it.
	private func watchApprovals() async {
		while !Task.isCancelled {
			guard let client else {
				try? await Task.sleep(for: .seconds(2))
				continue
			}
			do {
				var query = [URLQueryItem(name: "wait", value: "1")]
				if let approvalsVersion { query.append(URLQueryItem(name: "after", value: String(approvalsVersion))) }
				let list: ApprovalList = try await client.get("api/approvals", query: query, timeout: 40)
				approvalsVersion = list.version
				show(list.pending)
			} catch {
				approvalsVersion = nil
				try? await Task.sleep(for: .seconds(2))
			}
		}
	}

	private func show(_ pending: [Approval]) {
		let fresh = pending.filter { !announced.contains($0.id) }
		let gone = announced.subtracting(pending.map(\.id))
		announced = Set(pending.map(\.id))
		withAnimation(Motion.quick) { approvals = pending }
		if !gone.isEmpty { Notifier.remove(Array(gone)) }
		if !fresh.isEmpty {
			ApprovalPanel.shared.show()
			Notifier.post(fresh)
		}
		if pending.isEmpty { ApprovalPanel.shared.hide() }
	}

	/// "once", "always", or "deny". The request leaves the list at once; the long poll confirms.
	func answer(_ approval: Approval, _ answer: String) async {
		withAnimation(Motion.quick) { approvals.removeAll { $0.id == approval.id } }
		Notifier.remove([approval.id])
		if approvals.isEmpty { ApprovalPanel.shared.hide() }
		guard let client else { return }
		do {
			let _: Answered = try await client.post("api/approvals/\(approval.id)", ["answer": answer, "channel": "app"])
		} catch {
			alert = error.localizedDescription
		}
	}

	func answer(id: String, _ answer: String) async {
		if let approval = approvals.first(where: { $0.id == id }) { await self.answer(approval, answer) }
	}

	/// Tint a server's row, then fade the tint out, like a search result flashing in Xcode.
	func highlight(_ name: String?) {
		highlighted = name
		guard let name else { return }
		Task {
			try? await Task.sleep(for: .seconds(1.6))
			guard highlighted == name else { return }
			withAnimation(Motion.reduceMotion ? nil : .easeOut(duration: 0.5)) { highlighted = nil }
		}
	}

	/// plugboard://servers/<name>, from the sign-in result page.
	func open(_ url: URL) {
		guard url.scheme == "plugboard" else { return }
		if url.host() == "servers" {
			section = .servers
			let name = url.pathComponents.dropFirst().first
			highlight(name)
			// Back from a sign-in: open that server's page.
			if let name { serverPath = [name] }
		} else if url.host() == "activity" {
			section = .activity
		} else if url.host() == "approvals" {
			if !approvals.isEmpty { ApprovalPanel.shared.show() }
			return
		}
		Task { await update() }
	}

	private struct RefreshOutcome: Decodable { let server: String }
	private struct Answered: Decodable { let ok: Bool }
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
