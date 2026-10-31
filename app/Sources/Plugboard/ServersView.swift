import SwiftUI

struct ServersView: View {
	@Environment(Store.self) private var store
	// PLUGBOARD_SHEET=add|import opens a sheet at launch (for snapshots).
	@State private var adding = ProcessInfo.processInfo.environment["PLUGBOARD_SHEET"] == "add"
	@State private var importing = ProcessInfo.processInfo.environment["PLUGBOARD_SHEET"] == "import"

	var body: some View {
		ScrollViewReader { proxy in
			List {
				header
					.listRowSeparator(.hidden)
					.listRowInsets(EdgeInsets(top: 12, leading: 16, bottom: 8, trailing: 16))
				if store.servers.isEmpty {
					emptyState.listRowSeparator(.hidden)
				}
				let attention = store.needsUser
				if !attention.isEmpty {
					SwiftUI.Section {
						ForEach(attention) { link($0) }
					} header: {
						Label("Needs your attention", systemImage: "exclamationmark.circle").foregroundStyle(.orange)
					}
				}
				let ready = store.servers.filter { $0.enabled && !$0.needsUser }
				if !ready.isEmpty {
					SwiftUI.Section("Ready") {
						ForEach(ready) { link($0) }
					}
				}
				let off = store.servers.filter { !$0.enabled }
				if !off.isEmpty {
					SwiftUI.Section("Off") {
						ForEach(off) { link($0) }
					}
				}
			}
			.listStyle(.inset)
			.onChange(of: store.highlighted) { _, name in
				guard let name else { return }
				withAnimation { proxy.scrollTo(name, anchor: .center) }
			}
		}
		.navigationTitle("Servers")
		.navigationDestination(for: String.self) { name in ServerDetailView(name: name) }
		.toolbar {
			ToolbarItemGroup {
				Button { importing = true } label: { Label("Import", systemImage: "square.and.arrow.down") }
					.help("Add servers you already set up in Claude Code, Cursor, Codex, and others")
				Button { adding = true } label: { Label("Add Server", systemImage: "plus") }
					.help("Add an MCP server")
			}
		}
		.sheet(isPresented: $adding) { AddServerSheet() }
		.sheet(isPresented: $importing) { ImportSheet() }
	}

	/// A row that opens the server's page.
	private func link(_ server: Server) -> some View {
		NavigationLink(value: server.name) { ServerRow(server: server) }.id(server.name)
	}

	private var header: some View {
		HStack(spacing: 12) {
			SummaryTile(value: store.readyServers.count, label: "Ready", symbol: "checkmark", color: .green)
			SummaryTile(value: store.needsUser.count, label: "To fix", symbol: "exclamationmark", color: store.needsUser.isEmpty ? .gray : .orange)
			SummaryTile(value: store.readyServers.compactMap(\.tools).reduce(0, +), label: "Tools", symbol: "wrench.adjustable.fill", color: .blue)
			SummaryTile(value: store.connectedAgents.count, label: store.connectedAgents.count == 1 ? "Agent" : "Agents", symbol: "sparkles", color: .purple)
		}
	}

	private var emptyState: some View {
		ContentUnavailableView {
			Label("No servers yet", systemImage: "server.rack")
		} description: {
			Text("Add an MCP server, or import the ones your agents already use.")
		} actions: {
			Button("Import from Agents") { importing = true }
			Button("Add Server") { adding = true }.buttonStyle(.borderedProminent)
		}
	}
}

struct ServerRow: View {
	@Environment(Store.self) private var store
	let server: Server
	@State private var askingSecret = false
	@State private var confirmingRemove = false
	@State private var addingAccount = false

	var body: some View {
		HStack(spacing: 12) {
			ServerIcon(name: server.name, kind: server.kind, size: 36)
			VStack(alignment: .leading, spacing: 2) {
				HStack(spacing: 5) {
					Text(server.name).font(.headline).lineLimit(1)
					if server.readOnly {
						Image(systemName: "lock.fill")
							.font(.caption)
							.foregroundStyle(.secondary)
							.help("Read-only: agents can only run tools the server marks read-only")
					}
				}
				if let note = server.note, !note.isEmpty {
					Text(note).foregroundStyle(.secondary).lineLimit(1).help(note)
				}
				HStack(spacing: 6) {
					StatusLabel(text: server.enabled ? server.statusText : "Off", color: server.enabled ? server.color : .secondary, prominent: server.needsUser || server.status == "error")
					if let detail {
						Text("·").foregroundStyle(.tertiary)
						Text(detail).foregroundStyle(.secondary).lineLimit(1).help(detail)
					}
				}
			}
			.font(.callout)
			Spacer(minLength: 12)
			action
		}
		.padding(.vertical, 5)
		.opacity(server.enabled ? 1 : 0.55)
		.animation(Motion.quick, value: server.enabled)
		.listRowBackground(store.highlighted == server.name ? Color.accentColor.opacity(0.15) : nil)
		.contextMenu {
			if server.canSignIn { Button("Sign In…") { Task { await store.signIn(server.name) } } }
			Button(server.enabled ? "Turn Off" : "Turn On") { Task { await store.setEnabled(server.name, !server.enabled) } }
			if server.kind == "http" { Button("Add Another Account…") { addingAccount = true } }
			if let fix = server.fix { Button("Copy “\(fix)”") { copy(fix) } }
			Button("Copy Name") { copy(server.name) }
			Divider()
			Button("Remove \(server.name)…", role: .destructive) { confirmingRemove = true }
		}
		.sheet(isPresented: $askingSecret) { SecretSheet(server: server) }
		.sheet(isPresented: $addingAccount) {
			AddServerSheet(prefillURL: server.url, prefillName: nextAccountName(), notePrompt: "Which account is this? e.g. Personal workspace")
		}
		.confirmationDialog("Remove \(server.name)?", isPresented: $confirmingRemove) {
			Button("Remove", role: .destructive) { Task { await store.removeServer(server.name) } }
		} message: {
			Text("Its tools and sign-in are deleted. Agents can no longer use it.")
		}
	}

	/// After the status: what went wrong when the status alone does not say, else the tool count.
	private var detail: String? {
		if server.enabled, ["error", "needs-secret"].contains(server.status), let message = server.message, !message.isEmpty {
			return message.prefix(1).uppercased() + message.dropFirst()
		}
		guard let tools = server.tools, tools > 0 else { return server.kind == "stdio" ? "Local" : nil }
		let off = server.toolsOff ?? 0
		return off > 0 ? "\((tools - off).formatted()) of \(plural(tools, "tool")) on" : plural(tools, "tool")
	}

	private func nextAccountName() -> String {
		let base = server.name.replacing(/-\d+$/, with: "")
		var n = 2
		while store.servers.contains(where: { $0.name == "\(base)-\(n)" }) { n += 1 }
		return "\(base)-\(n)"
	}

	@ViewBuilder private var action: some View {
		if store.signingIn.contains(server.name) {
			HStack(spacing: 8) {
				ProgressView().controlSize(.small)
				Text("Waiting for the browser…").font(.callout).foregroundStyle(.secondary)
			}
			.transition(.opacity)
		} else if server.canSignIn {
			Button(server.status == "auth-expired" ? "Sign In Again" : "Sign In") {
				Task { await store.signIn(server.name) }
			}
			.buttonStyle(.borderedProminent)
		} else if server.status == "needs-secret" {
			Button("Set Secret…") { askingSecret = true }.buttonStyle(.borderedProminent)
		}
	}
}

struct SecretSheet: View {
	@Environment(Store.self) private var store
	@Environment(\.dismiss) private var dismiss
	let server: Server
	@State private var value = ""
	@State private var saving = false

	private var name: String { server.missingSecrets?.first ?? "" }

	var body: some View {
		VStack(alignment: .leading, spacing: 16) {
			HStack(spacing: 12) {
				ServerIcon(name: server.name, kind: server.kind, size: 40)
				VStack(alignment: .leading) {
					Text("\(server.name) needs \(name)").font(.headline)
					Text("Saved in Plugboard’s vault, encrypted with a key in your login keychain.").font(.callout).foregroundStyle(.secondary)
				}
			}
			SecureField(name, text: $value).textFieldStyle(.roundedBorder)
			HStack {
				Spacer()
				Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
				Button(saving ? "Saving…" : "Save") {
					saving = true
					Task {
						await store.setSecret(name, value: value)
						dismiss()
					}
				}
				.keyboardShortcut(.defaultAction)
				.disabled(value.isEmpty || saving)
			}
		}
		.padding(20)
		.frame(width: 420)
	}
}
