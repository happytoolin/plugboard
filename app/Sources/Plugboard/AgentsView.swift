import SwiftUI

/// The agents that use Plugboard: which are connected, a button to connect each, and how any other
/// MCP client can, by command or by URL.
struct AgentsView: View {
	@Environment(Store.self) private var store

	var body: some View {
		RowsPage {
			RowsSection(title: "Your agents") {
				if let error = store.agentsError {
					LoadFailure(title: "Couldn’t list your agents", detail: error) { await store.loadAgents() }.pageRow()
				}
				ForEach(store.agents) { AgentRow(agent: $0).pageRow() }
				if store.agents.isEmpty && store.agentsError == nil {
					HStack(spacing: 8) {
						ProgressView().controlSize(.small)
						Text("Looking for agents…").foregroundStyle(.secondary)
					}
					.pageRow()
				}
			}
			RowsSection(title: "Other clients", help: "Only this Mac can use these, while Plugboard runs. Claude’s custom connectors reach servers over the internet, so for Claude Desktop use its button above.") {
				ConnectDetail(label: "Command", detail: "A stdio server named “plugboard”", value: store.agentCommand.joined(separator: " ")).pageRow(8)
				if let endpoint = store.endpoint, let token = store.agentToken {
					ConnectDetail(label: "URL", detail: "For clients that connect over HTTP", value: endpoint.absoluteString).pageRow(8)
					ConnectDetail(label: "Header", detail: "Sent with the URL. The key works like a password.", value: "Authorization: Bearer \(token)", shown: "Authorization: Bearer ••••••••").pageRow(8)
					ConnectDetail(label: "URL with key", detail: "For clients that only take a URL. The key works like a password.", value: "\(endpoint.absoluteString)/\(token)", shown: "\(endpoint.absoluteString)/••••••••").pageRow(8)
				}
			}
		}
		.navigationTitle("Agents")
		.task { await store.loadAgents() }
	}
}

struct AgentRow: View {
	@Environment(Store.self) private var store
	let agent: AgentClient
	@State private var confirmingRestart = false

	var body: some View {
		HStack(spacing: 12) {
			AgentIcon(id: agent.id, size: 30)
			Text(agent.label).font(.headline)
			Spacer()
			if store.busyAgents.contains(agent.id) {
				ProgressView().controlSize(.small)
			} else if agent.needsRestart == true {
				StatusPill(text: "Restart to load", color: .orange)
					.help("\(agent.label) was already open when Plugboard was added. It reads its settings when it starts.")
				Button("Restart \(agent.label)") { confirmingRestart = true }
					.buttonStyle(.borderedProminent)
			} else if agent.connected {
				StatusPill(text: "Connected", color: .green)
				Button("Disconnect") { Task { await store.setAgent(agent.id, connected: false) } }
			} else if agent.present {
				Button("Connect") { Task { await store.setAgent(agent.id, connected: true) } }.buttonStyle(.borderedProminent)
			} else {
				StatusPill(text: "Not installed", color: .secondary)
			}
		}
		.opacity(agent.present ? 1 : 0.6)
		.confirmationDialog("Restart \(agent.label)?", isPresented: $confirmingRestart) {
			Button("Restart") { Task { await store.restartAgent(agent) } }
		} message: {
			Text("\(agent.label) quits and opens again, then loads Plugboard. Its conversations are kept.")
		}
	}
}

/// One way to connect: what it is, its value (masked when it holds the key), and a Copy button.
private struct ConnectDetail: View {
	let label: String
	let detail: String
	let value: String
	var shown: String?
	@State private var copied = false

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: 12) {
			Text(label)
				.frame(width: 110, alignment: .leading)
				.help(detail)
			Text(shown ?? value)
				.font(.callout.monospaced())
				.lineLimit(1)
				.truncationMode(.middle)
				.frame(maxWidth: .infinity, alignment: .leading)
			Button {
				copy(value)
				copied = true
				Task {
					try? await Task.sleep(for: .seconds(1.5))
					copied = false
				}
			} label: {
				Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
					.contentTransition(.symbolEffect(.replace))
			}
			.help(shown == nil ? "Copy" : "Copy, key included")
		}
	}
}

/// The agent's own app icon when it is an installed app, else a symbol.
struct AgentIcon: View {
	let id: String
	var size: CGFloat = 28

	/// Bundle ids of the agents that are Mac apps (Claude Code, claude.ai and the Claude app's local
	/// agent mode show the Claude app's icon).
	static let bundles = ["cursor": "com.todesktop.230313mzl4w4u92", "claude-desktop": "com.anthropic.claudefordesktop", "claude-code": "com.anthropic.claudefordesktop", "claude-ai": "com.anthropic.claudefordesktop", "local-agent-mode-plugboard": "com.anthropic.claudefordesktop", "codex": "com.openai.codex", "devin": "com.exafunction.windsurf", "windsurf-client": "com.exafunction.windsurf"]

	/// What agents call themselves when they connect, said as people say them.
	static let names = ["claude-code": "Claude Code", "claude-ai": "claude.ai", "claude-desktop": "Claude", "local-agent-mode-plugboard": "Claude (local agent)", "codex": "Codex", "cursor": "Cursor", "pi": "Pi", "devin": "Devin", "windsurf-client": "Devin", "cli": "plug CLI"]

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

	var body: some View {
		if id == "pi" {
			PiMark()
				.fill(Color(white: 0.965))
				.padding(size * 0.24)
				.frame(width: size, height: size)
				.background(Color(white: 0.067), in: RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
		} else if let bundle = Self.bundles[id], let icon = Self.appIcon(bundle) {
			Image(nsImage: icon)
				.resizable()
				.frame(width: size, height: size)
		} else {
			Image(systemName: "terminal.fill")
				.font(.system(size: size * 0.45, weight: .semibold))
				.foregroundStyle(.white)
				.frame(width: size, height: size)
				.background(Color.indigo, in: RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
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
