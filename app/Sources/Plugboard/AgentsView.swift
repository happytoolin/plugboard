import SwiftUI

/// The agents that use Plugboard: which are connected, a button to connect each, and how any other
/// MCP client can, by command or by URL.
struct AgentsView: View {
	@Environment(Store.self) private var store

	var body: some View {
		List {
			intro.listRowSeparator(.hidden).listRowInsets(EdgeInsets(top: 12, leading: 16, bottom: 8, trailing: 16))
			SwiftUI.Section("Your agents") {
				ForEach(store.agents) { AgentRow(agent: $0) }
				if store.agents.isEmpty { Text("Looking for agents…").foregroundStyle(.secondary) }
			}
			SwiftUI.Section {
				ConnectDetail(label: "Command", detail: "A stdio server named “plugboard”", value: store.agentCommand.joined(separator: " "))
				if let endpoint = store.endpoint, let token = store.agentToken {
					ConnectDetail(label: "Server URL", detail: "For clients that connect over HTTP", value: endpoint.absoluteString)
					ConnectDetail(label: "Header", detail: "Sent with the URL", value: "Authorization: Bearer \(token)", shown: "Authorization: Bearer ••••••••")
					ConnectDetail(label: "URL with key", detail: "For clients that only take a URL", value: "\(endpoint.absoluteString)/\(token)", shown: "\(endpoint.absoluteString)/••••••••")
				}
			} header: {
				Text("Any other MCP client")
			} footer: {
				Text("The key works like a password: only this Mac can use it, and only while Plugboard runs. Claude’s custom connectors reach servers over the internet, so for Claude Desktop use its button above.")
					.font(.callout)
					.foregroundStyle(.secondary)
			}
		}
		.listStyle(.inset)
		.navigationTitle("Agents")
		.task { await store.loadAgents() }
	}

	private var intro: some View {
		HStack(spacing: 12) {
			SummaryTile(value: store.connectedAgents.count, label: "Connected", symbol: "link", color: .purple)
			SummaryTile(value: store.agents.filter(\.present).count, label: "Installed", symbol: "app.badge.checkmark.fill", color: .blue)
			SummaryTile(value: store.readyServers.count, label: "Servers they share", symbol: "server.rack", color: .green)
		}
	}
}

struct AgentRow: View {
	@Environment(Store.self) private var store
	let agent: AgentClient
	@State private var confirmingRestart = false

	private var subtitle: String {
		if !agent.present { return "Not installed" }
		if agent.needsRestart == true { return "Added. It loads Plugboard the next time it starts." }
		return agent.connected ? "Uses Plugboard for its MCP servers" : "Installed, not using Plugboard yet"
	}

	var body: some View {
		HStack(spacing: 12) {
			AgentIcon(id: agent.id, size: 34)
			VStack(alignment: .leading, spacing: 3) {
				Text(agent.label).font(.headline)
				Text(subtitle).font(.callout).foregroundStyle(.secondary)
			}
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
		.padding(.vertical, 6)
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
			VStack(alignment: .leading, spacing: 2) {
				Text(label)
				Text(detail).font(.caption).foregroundStyle(.secondary)
			}
			.frame(width: 180, alignment: .leading)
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
		.padding(.vertical, 3)
	}
}

/// The agent's own app icon when it is an installed app, else a symbol.
struct AgentIcon: View {
	let id: String
	var size: CGFloat = 28

	/// Bundle ids of the agents that are Mac apps (Claude Code shows the Claude app's icon).
	static let bundles = ["cursor": "com.todesktop.230313mzl4w4u92", "claude-desktop": "com.anthropic.claudefordesktop", "claude-code": "com.anthropic.claudefordesktop", "codex": "com.openai.codex"]

	var body: some View {
		if let bundle = Self.bundles[id], let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) {
			Image(nsImage: NSWorkspace.shared.icon(forFile: url.path(percentEncoded: false)))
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
