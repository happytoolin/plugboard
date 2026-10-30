import SwiftUI

/// One server, every control in one place: on or off, read-only, its note, another account, and
/// each of its tools on or off with its own approval level.
struct ServerDetailView: View {
	@Environment(Store.self) private var store
	let name: String
	@State private var query = ""
	@State private var note = ""
	@State private var addingAccount = false
	@State private var confirmingRemove = false
	@State private var askingSecret = false

	private var server: Server? { store.servers.first { $0.name == name } }

	var body: some View {
		Group {
			if let server {
				content(server)
			} else {
				ContentUnavailableView("No server named \(name)", systemImage: "questionmark.circle")
			}
		}
		.navigationTitle(name)
		.task {
			note = server?.note ?? ""
			await store.loadTools(name)
		}
	}

	private func content(_ server: Server) -> some View {
		let tools = store.tools[name] ?? []
		let shown = query.isEmpty ? tools : tools.filter { $0.name.localizedCaseInsensitiveContains(query) || $0.description.localizedCaseInsensitiveContains(query) }
		return List {
			header(server).listRowSeparator(.hidden).padding(.vertical, 8)

			SwiftUI.Section("Settings") {
				Toggle(isOn: Binding(get: { server.enabled }, set: { on in Task { await store.setEnabled(name, on) } })) {
					Text("On")
					Text(server.enabled ? "Agents can use this server." : "Agents don’t see this server. Nothing is deleted.")
				}
				.toggleStyle(.switch)
				Toggle(isOn: Binding(get: { server.readOnly }, set: { on in Task { await store.setReadOnly(name, on) } })) {
					Text("Read-only")
					Text("Only tools the server marks read-only can run. A rule naming one tool can still allow it.")
				}
				.toggleStyle(.switch)
				HStack {
					TextField("Note for agents", text: $note, prompt: Text("Which account this is, or how to treat it"))
						.onSubmit { Task { await store.setNote(name, note) } }
					if note != (server.note ?? "") {
						Button("Save") { Task { await store.setNote(name, note) } }
					}
				}
				if let target = server.url ?? server.command {
					LabeledContent("Connects to") {
						Text(target).font(.callout.monospaced()).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
					}
				}
				HStack {
					if server.kind == "http" {
						Button { addingAccount = true } label: { Label("Add Another Account…", systemImage: "person.2") }
							.help("Connect a second \(name) account, workspace, or project as its own server")
					}
					Spacer()
					Button("Remove \(name)…", role: .destructive) { confirmingRemove = true }
				}
			}

			SwiftUI.Section {
				if tools.isEmpty {
					Text(server.needsUser ? "Sign in or fix the server to see its tools." : "Loading tools…").foregroundStyle(.secondary)
				}
				ForEach(shown) { tool in
					ToolRow(tool: tool, server: name)
				}
			} header: {
				HStack {
					Text("Tools")
					if !tools.isEmpty {
						Text("\(tools.filter(\.on).count) of \(tools.count) on").foregroundStyle(.secondary)
					}
					Spacer()
					TextField("Filter", text: $query).textFieldStyle(.roundedBorder).frame(width: 180)
					Menu {
						Button("Turn All On") { Task { await store.setTools(allOffPatterns(server), server: name, on: true) } }
							.disabled((server.disabledTools ?? []).isEmpty)
						Button("Turn All Off") { Task { await store.setTools([server.toolPrefix + "*"], server: name, on: false) } }
					} label: {
						Image(systemName: "ellipsis.circle")
					}
					.menuStyle(.borderlessButton)
					.fixedSize()
				}
			}
		}
		.listStyle(.inset)
		.sheet(isPresented: $addingAccount) {
			AddServerSheet(prefillURL: server.url, prefillName: nextName(), notePrompt: "Which account is this? e.g. Personal workspace")
		}
		.sheet(isPresented: $askingSecret) { SecretSheet(server: server) }
		.confirmationDialog("Remove \(name)?", isPresented: $confirmingRemove) {
			Button("Remove", role: .destructive) {
				Task {
					await store.removeServer(name)
					store.highlighted = nil
				}
			}
		} message: {
			Text("Its tools and sign-in are deleted. Agents can no longer use it.")
		}
	}

	private func header(_ server: Server) -> some View {
		HStack(alignment: .top, spacing: 16) {
			ServerIcon(name: server.name, kind: server.kind, size: 60)
			VStack(alignment: .leading, spacing: 6) {
				HStack(spacing: 8) {
					Text(server.name).font(.title.weight(.semibold))
					if server.readOnly { Chip(text: "Read-only", symbol: "lock.fill", color: .blue) }
				}
				Text(server.subtitle).foregroundStyle(.secondary)
				HStack(spacing: 6) {
					StatusPill(text: server.enabled ? server.statusText : "Off", color: server.enabled ? server.color : .secondary)
					if let total = server.tools, total > 0 {
						Chip(text: (server.toolsOff ?? 0) > 0 ? "\(total - (server.toolsOff ?? 0)) of \(total) tools on" : "\(total) tools", symbol: "wrench.adjustable")
					}
					if let era = server.era { Chip(text: era.protocolVersion, symbol: era.era == "modern" ? "bolt.fill" : "clock.arrow.circlepath") }
					Chip(text: server.kind == "stdio" ? "Local" : "Remote", symbol: server.kind == "stdio" ? "desktopcomputer" : "globe")
				}
			}
			Spacer()
			if store.signingIn.contains(name) {
				ProgressView().controlSize(.small)
			} else if server.canSignIn {
				Button(server.status == "auth-expired" ? "Sign In Again" : "Sign In") { Task { await store.signIn(name) } }
					.buttonStyle(.borderedProminent)
					.controlSize(.large)
			} else if server.status == "needs-secret" {
				Button("Set Secret…") { askingSecret = true }.buttonStyle(.borderedProminent).controlSize(.large)
			}
		}
	}

	/// The patterns that keep tools off, as `plug tools on` takes them.
	private func allOffPatterns(_ server: Server) -> [String] {
		(server.disabledTools ?? []).map { server.toolPrefix + $0 }
	}

	/// linear → linear-2, linear-2 → linear-3: a free name for the next account.
	private func nextName() -> String {
		let base = name.replacing(/-\d+$/, with: "")
		var n = 2
		while store.servers.contains(where: { $0.name == "\(base)-\(n)" }) { n += 1 }
		return "\(base)-\(n)"
	}
}

/// A tool: switch, name, what it does, its hints, and its approval level.
private struct ToolRow: View {
	@Environment(Store.self) private var store
	let tool: ToolInfo
	let server: String

	var body: some View {
		HStack(alignment: .top, spacing: 12) {
			Toggle("", isOn: Binding(get: { tool.on }, set: { on in Task { await store.setTools([tool.id], server: server, on: on) } }))
				.labelsHidden()
				.toggleStyle(.switch)
				.controlSize(.small)
				.help(tool.on ? "Turn off: agents won’t see this tool" : tool.offBy.map { "Off by the pattern \($0)" } ?? "Turn on")
			VStack(alignment: .leading, spacing: 3) {
				HStack(spacing: 6) {
					Text(tool.title ?? tool.name).fontWeight(.medium)
					if tool.readOnly { Chip(text: "Reads only", symbol: "eye", color: .green) }
					if tool.destructive { Chip(text: "Destructive", symbol: "exclamationmark.triangle.fill", color: .orange) }
					if let offBy = tool.offBy, offBy.contains("*") { Chip(text: "Off by \(offBy)", symbol: "line.3.horizontal.decrease", color: .secondary) }
				}
				if !tool.description.isEmpty {
					Text(tool.description).font(.callout).foregroundStyle(.secondary).lineLimit(2)
				}
				Text(tool.id).font(.caption.monospaced()).foregroundStyle(.tertiary).textSelection(.enabled)
			}
			Spacer()
			if tool.on { PolicyMenu(tool: tool, server: server) }
		}
		.padding(.vertical, 4)
		.opacity(tool.on ? 1 : 0.5)
	}
}

/// What happens when an agent calls the tool: allowed, asked, or denied, and why.
private struct PolicyMenu: View {
	@Environment(Store.self) private var store
	let tool: ToolInfo
	let server: String

	private static let words = ["allow": "Allowed", "ask": "Asks first", "deny": "Blocked"]
	private static let colors: [String: Color] = ["allow": .green, "ask": .orange, "deny": .red]

	var body: some View {
		Menu {
			Section("When an agent calls it") {
				Button("Allow") { Task { await store.setPolicy(tool, server: server, level: "allow") } }
				Button("Ask first") { Task { await store.setPolicy(tool, server: server, level: "ask") } }
				Button("Block") { Task { await store.setPolicy(tool, server: server, level: "deny") } }
			}
			if tool.rule != nil {
				Divider()
				Button("Use the default") { Task { await store.setPolicy(tool, server: server, level: nil) } }
			}
		} label: {
			StatusPill(text: Self.words[tool.policy.level] ?? tool.policy.level, color: Self.colors[tool.policy.level] ?? .secondary)
		}
		.menuStyle(.borderlessButton)
		.menuIndicator(.visible)
		.fixedSize()
		.help(tool.rule != nil ? "Set for this tool (\(tool.policy.reason))" : "Default: \(tool.policy.reason)")
	}
}
