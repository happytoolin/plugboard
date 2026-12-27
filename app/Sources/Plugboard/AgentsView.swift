import SwiftUI

/// The agents that use Plugboard: which are connected, a button to connect each, and how any other
/// MCP client can, by command or by URL. Laid out as a server's page is.
struct AgentsView: View {
	@Environment(Store.self) private var store

	var body: some View {
		Form {
			Section(store.agents.isEmpty && store.agentsError == nil ? "Agents Plugboard works with" : "Your agents") {
				if let failure = store.agentsError {
					PlugFailureRow(failure: failure) { await store.loadAgents() }
				} else if store.agents.isEmpty {
					LookingForAgents()
				}
				ForEach(agents) { AgentRow(agent: $0) }
			}
			if !ways.isEmpty {
				Section {
					ForEach(ways) { ConnectDetail(way: $0) }
				} header: {
					Text("Other agents")
				} footer: {
					Text("Add one of these to the agent’s MCP settings. They work only on this Mac, while Plugboard runs.")
						.help("Claude’s custom connectors reach servers over the internet, so they can’t use these. Connect Claude Desktop with its button above.")
				}
			}
		}
		.formStyle(.grouped)
		.blurUnderToolbar()
		.animation(Motion.quick, value: store.busyAgents)
		.navigationTitle("Agents")
		.task { await store.loadAgents() }
		.task { await store.loadActivityStats() }
		// Back from Terminal or System Settings, where a missing or blocked plug is put right.
		.onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
			if store.agentsError != nil { Task { await store.loadAgents() } }
		}
	}

	/// One that waits for a restart first, and the ones that aren't on this Mac last.
	private var agents: [AgentClient] {
		let waiting = store.agents.filter { $0.needsRestart == true }
		let here = store.agents.filter { $0.present && $0.needsRestart != true }
		return waiting + here + store.agents.filter { !$0.present && $0.needsRestart != true }
	}

	/// How any other agent connects: by command when plug works, by URL while Plugboard runs.
	private var ways: [WayToConnect] {
		var ways: [WayToConnect] = []
		if !store.agentCommand.isEmpty, store.agentsError?.stopsPlug != true {
			ways.append(WayToConnect(label: "Command", detail: "For agents that run a command", value: store.agentCommand.joined(separator: " ")))
		}
		if let endpoint = store.endpoint, let key = store.agentToken {
			let hidden = "••••••••"
			ways.append(WayToConnect(label: "URL", detail: "For agents that connect over HTTP", value: endpoint.absoluteString))
			ways.append(WayToConnect(label: "Header", detail: "Goes with the URL. Its key works like a password.", value: "Authorization: Bearer \(key)", shown: "Authorization: Bearer \(hidden)"))
			ways.append(WayToConnect(label: "URL with key", detail: "For agents that only take a URL. Works like a password.", value: "\(endpoint.absoluteString)/\(key)", shown: "\(endpoint.absoluteString)/\(hidden)"))
		}
		return ways
	}
}

/// While plug looks: what it looks for, in the places the answers will take, so the page stays still.
private struct LookingForAgents: View {
	var body: some View {
		HStack(spacing: 12) {
			ProgressView().controlSize(.small).frame(width: 30)
			Text("Looking for agents on this Mac…").foregroundStyle(.secondary)
		}
		ForEach(AgentIcon.connectable, id: \.self) { id in
			HStack(spacing: 12) {
				AgentIcon(id: id, size: 30)
				Text(AgentIcon.names[id] ?? id).font(.headline)
			}
			.padding(.vertical, 2)
			.opacity(0.4)
			.accessibilityHidden(true)
		}
	}
}

/// One agent: its state in words under its name, and the one thing to do about it.
struct AgentRow: View {
	@Environment(Store.self) private var store
	let agent: AgentClient
	@State private var confirmingRestart = false

	var body: some View {
		HStack(spacing: 12) {
			AgentIcon(id: agent.id, size: 30)
			VStack(alignment: .leading, spacing: 2) {
				Text(agent.label).font(.headline)
				status.font(.callout)
			}
			.accessibilityElement(children: .combine)
			Spacer(minLength: 12)
			if busy {
				ProgressView().controlSize(.small)
			} else {
				action.disabled(store.agentsError?.stopsPlug == true)
			}
		}
		.padding(.vertical, 2)
		.opacity(agent.present ? 1 : 0.6)
		.confirmationDialog("Restart \(agent.label)?", isPresented: $confirmingRestart) {
			Button("Restart") { Task { await store.restartAgent(agent) } }
		} message: {
			Text("\(agent.label) quits and opens again, then loads Plugboard. Its conversations are kept.")
		}
	}

	private var busy: Bool { store.busyAgents.contains(agent.id) }
	private var uses: AgentUse { AgentUse(of: agent.id, in: store.activityStats) }

	@ViewBuilder private var status: some View {
		if busy {
			Text(agent.needsRestart == true ? "Restarting…" : agent.connected ? "Disconnecting…" : "Connecting…").foregroundStyle(.secondary)
		} else if agent.needsRestart == true {
			StatusLabel(text: "Restart it to load Plugboard", color: .orange, prominent: true)
				.help("\(agent.label) was already open when Plugboard was added. It reads its settings when it starts.")
		} else if agent.connected {
			HStack(spacing: 5) {
				// The list couldn't be read again: what it said before may be out of date.
				StatusLabel(text: store.agentsError == nil ? "Connected" : "Connected when last checked", color: store.agentsError == nil ? .green : .secondary.opacity(0.6))
				if agent.id == "t3-code" {
					Text("· the agents it runs show under their own names").foregroundStyle(.secondary)
				} else if let text = uses.text {
					Text("· \(text)").foregroundStyle(.secondary)
				}
			}
			.help("New sessions in \(agent.label) use Plugboard. One that was already open needs a restart.")
		} else {
			StatusLabel(text: agent.present ? "Not connected" : "Not installed", color: .secondary.opacity(0.6))
		}
	}

	@ViewBuilder private var action: some View {
		if agent.needsRestart == true {
			Button("Restart…") { confirmingRestart = true }.buttonStyle(.borderedProminent)
		} else if agent.connected {
			Menu {
				if let client = uses.client {
					Button("Show Its Runs") {
						store.activityFilter = ActivityFilter(agent: client)
						store.navigate(to: .activity(nil))
					}
					Divider()
				}
				Button("Disconnect") { Task { await store.setAgent(agent.id, connected: false) } }
			} label: {
				Image(systemName: "ellipsis.circle")
			}
			.menuStyle(.borderlessButton)
			.menuIndicator(.hidden)
			.fixedSize()
			.help("See what it ran, or disconnect it")
			.accessibilityLabel("More for \(agent.label)")
		} else if agent.present {
			Button("Connect") { Task { await store.setAgent(agent.id, connected: true) } }
				.buttonStyle(.borderedProminent)
				.help("Adds Plugboard to \(agent.label)’s MCP settings, after saving a copy of them")
		}
	}
}

/// How much an agent used Plugboard in the last 24 hours. Agents don't always call themselves what
/// Plugboard's list calls them: the Claude app connects as claude-ai.
struct AgentUse: Equatable {
	/// Nil until the day's totals are known.
	var runs: Int?
	/// The name most of its runs are under, for Activity's filter.
	var client: String?

	private static let aliases = ["claude-desktop": ["claude-desktop", "claude-ai", "local-agent-mode-plugboard"], "devin": ["devin", "windsurf-client"], "codex": ["codex", "codex-mcp-client"]]

	/// T3 Code runs other agents, and each one gives Plugboard its own name.
	private static let runsOthers: Set = ["t3-code"]

	init(of agent: String, in stats: ActivityStats?) {
		guard let stats, !Self.runsOthers.contains(agent) else { return }
		let names = Self.aliases[agent] ?? [agent]
		let found = stats.agents.filter { names.contains($0.client.lowercased()) }
		runs = found.reduce(0) { $0 + $1.runs }
		client = found.max { $0.runs < $1.runs }?.client
	}

	var text: String? { runs.map { $0 == 0 ? "no runs in the last 24 hours" : "\(plural($0, "run")) in the last 24 hours" } }
}

/// One way for an agent Plugboard doesn't know to connect. `shown` hides the key the value holds.
struct WayToConnect: Identifiable {
	let label: String
	let detail: String
	let value: String
	var shown: String?
	var id: String { label }
}

private struct ConnectDetail: View {
	let way: WayToConnect

	var body: some View {
		LabeledContent {
			HStack(spacing: 10) {
				Text(way.shown ?? way.value)
					.font(.callout.monospaced())
					.lineLimit(1)
					.truncationMode(.middle)
					.help(way.shown ?? way.value)
				CopyButton(value: way.value, name: way.shown == nil ? way.label : "\(way.label), key included")
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				Text(way.label)
				Text(way.detail).font(.caption).foregroundStyle(.secondary)
			}
			.fixedSize()
		}
	}
}

/// The agent's own app icon when it is an installed app, else a symbol.
struct AgentIcon: View {
	let id: String
	var size: CGFloat = 28

	/// Bundle ids of the agents that are Mac apps (Claude Code, claude.ai and the Claude app's local
	/// agent mode show the Claude app's icon).
	static let bundles = ["cursor": "com.todesktop.230313mzl4w4u92", "claude-desktop": "com.anthropic.claudefordesktop", "claude-code": "com.anthropic.claudefordesktop", "claude-ai": "com.anthropic.claudefordesktop", "local-agent-mode-plugboard": "com.anthropic.claudefordesktop", "codex": "com.openai.codex", "codex-mcp-client": "com.openai.codex", "t3-code": "com.t3tools.t3code", "devin": "com.exafunction.windsurf", "windsurf-client": "com.exafunction.windsurf"]

	/// What agents call themselves when they connect, said as people say them.
	static let names = ["claude-code": "Claude Code", "claude-ai": "claude.ai", "claude-desktop": "Claude Desktop", "local-agent-mode-plugboard": "Claude (local agent)", "codex": "Codex", "codex-mcp-client": "Codex", "t3-code": "T3 Code", "cursor": "Cursor", "pi": "Pi", "devin": "Devin", "windsurf-client": "Devin", "cli": "plug CLI"]

	/// The agents `plug connect` can set up, in its order.
	static let connectable = ["claude-code", "codex", "cursor", "pi", "claude-desktop", "devin", "t3-code"]

	/// An agent's name for showing: a known one, else the label Plugboard's agent list gives, else the id.
	@MainActor static func name(_ id: String, in store: Store) -> String {
		names[id] ?? store.agents.first { $0.id == id }?.label ?? id
	}

	/// The app's own full-colour icon. `NSWorkspace.icon(forFile:)` follows the system icon style, so
	/// with Clear or Tinted icons every agent would come out grey; the bundle's .icns file does not.
	@MainActor static func appIcon(_ bundleId: String) -> NSImage? {
		if let cached = iconCache[bundleId] { return cached }
		let icon = loadIcon(bundleId)
		iconCache[bundleId] = icon
		return icon
	}

	@MainActor private static var iconCache: [String: NSImage?] = [:]

	private static func loadIcon(_ bundleId: String) -> NSImage? {
		guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else { return nil }
		if let bundle = Bundle(url: url), let file = bundle.object(forInfoDictionaryKey: "CFBundleIconFile") as? String {
			let name = file.hasSuffix(".icns") ? file : "\(file).icns"
			if let image = NSImage(contentsOf: url.appending(path: "Contents/Resources/\(name)")) { return image }
		}
		return NSWorkspace.shared.icon(forFile: url.path(percentEncoded: false))
	}

	/// The tile the icons drawn here have: apps' own icons leave a margin around theirs.
	private var tile: CGFloat { size * 0.82 }

	var body: some View {
		if id == "pi" {
			PiMark()
				.fill(Color(white: 0.965))
				.padding(tile * 0.24)
				.frame(width: tile, height: tile)
				.background(Color(white: 0.067), in: RoundedRectangle(cornerRadius: tile * 0.24, style: .continuous))
				.frame(width: size, height: size)
		} else if let bundle = Self.bundles[id], let icon = Self.appIcon(bundle) {
			Image(nsImage: icon)
				.resizable()
				.frame(width: size, height: size)
		} else {
			Image(systemName: "terminal.fill")
				.font(.system(size: tile * 0.45, weight: .semibold))
				.foregroundStyle(.white)
				.frame(width: tile, height: tile)
				.background(Color.indigo, in: RoundedRectangle(cornerRadius: tile * 0.24, style: .continuous))
				.frame(width: size, height: size)
		}
	}
}

/// Pi's logo (pi.dev): three blocks on a 560-point square.
struct PiMark: Shape {
	func path(in rect: CGRect) -> Path {
		let s = min(rect.width, rect.height) / 560
		let polygons: [[(CGFloat, CGFloat)]] = [
			[(420, 280), (280, 280), (280, 140), (0, 140), (0, 0), (420, 0)],
			[(560, 560), (420, 560), (420, 280), (560, 280)],
			[(140, 560), (0, 560), (0, 140), (140, 140), (140, 280), (280, 280), (280, 420), (140, 420)],
		]
		var path = Path()
		for points in polygons {
			path.addLines(points.map { CGPoint(x: rect.minX + $0.0 * s, y: rect.minY + $0.1 * s) })
			path.closeSubpath()
		}
		return path
	}
}
