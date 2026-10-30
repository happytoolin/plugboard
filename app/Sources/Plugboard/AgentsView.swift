import SwiftUI

/// The agents that use Plugboard: which are connected, a button to connect each, and how any other
/// MCP client can.
struct AgentsView: View {
	@Environment(Store.self) private var store

	var body: some View {
		List {
			intro.listRowSeparator(.hidden).listRowInsets(EdgeInsets(top: 12, leading: 16, bottom: 8, trailing: 16))
			SwiftUI.Section("Your agents") {
				ForEach(store.agents) { AgentRow(agent: $0) }
				if store.agents.isEmpty { Text("Looking for agents…").foregroundStyle(.secondary) }
			}
			SwiftUI.Section("Any other MCP client") {
				VStack(alignment: .leading, spacing: 8) {
					Text("Add a stdio MCP server named “plugboard” that runs:").foregroundStyle(.secondary)
					HStack {
						CodeBlock(text: store.agentCommand.joined(separator: " "), maxHeight: 40)
						Button { copy(store.agentCommand.joined(separator: " ")) } label: { Label("Copy", systemImage: "doc.on.doc") }
					}
					if let endpoint = store.endpoint {
						Text("Clients that speak HTTP can use \(endpoint.absoluteString) with the token in ~/Library/Application Support/Plugboard/token.")
							.font(.callout)
							.foregroundStyle(.secondary)
							.textSelection(.enabled)
					}
				}
				.padding(.vertical, 4)
			}
		}
		.listStyle(.inset)
		.navigationTitle("Agents")
		.task { await store.loadAgents() }
	}

	private var intro: some View {
		HStack(spacing: 12) {
			SummaryTile(value: "\(store.connectedAgents.count)", label: "Connected", symbol: "link.circle.fill", color: .purple)
			SummaryTile(value: "\(store.agents.filter(\.present).count)", label: "Installed", symbol: "app.badge.checkmark.fill", color: .blue)
			SummaryTile(value: "\(store.readyServers.count)", label: "Servers they share", symbol: "server.rack", color: .green)
		}
	}
}

struct AgentRow: View {
	@Environment(Store.self) private var store
	let agent: AgentClient

	var body: some View {
		HStack(spacing: 12) {
			AgentIcon(id: agent.id, size: 34)
			VStack(alignment: .leading, spacing: 3) {
				Text(agent.label).font(.headline)
				Text(agent.present ? (agent.connected ? "Uses Plugboard for its MCP servers" : "Installed, not using Plugboard yet") : "Not installed")
					.font(.callout)
					.foregroundStyle(.secondary)
			}
			Spacer()
			if store.busyAgents.contains(agent.id) {
				ProgressView().controlSize(.small)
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
	}
}

/// The agent's own app icon when it is an installed app, else a symbol.
struct AgentIcon: View {
	let id: String
	var size: CGFloat = 28

	private static let bundles = ["cursor": "com.todesktop.230313mzl4w4u92", "claude-desktop": "com.anthropic.claudefordesktop", "claude-code": "com.anthropic.claudefordesktop", "codex": "com.openai.codex"]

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
				.background(Color.indigo.gradient, in: RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
		}
	}
}
