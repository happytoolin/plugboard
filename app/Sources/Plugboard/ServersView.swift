import SwiftUI

/// Servers: the list on the left, the selected server's page on the right, as in Mail. Rows are an
/// icon, a name, and a status dot; the details live on the page and in tooltips.
struct ServersView: View {
	@Environment(Store.self) private var store
	// PLUGBOARD_SHEET=add|import opens a sheet at launch (for snapshots).
	@State private var adding = ProcessInfo.processInfo.environment["PLUGBOARD_SHEET"] == "add"
	@State private var importing = ProcessInfo.processInfo.environment["PLUGBOARD_SHEET"] == "import"

	var body: some View {
		@Bindable var store = store
		Group {
			if store.servers.isEmpty {
				NavigationStack {
					ContentUnavailableView {
						Label("No servers yet", systemImage: "server.rack")
					} description: {
						Text("Add one, or import the ones your agents use.")
					} actions: {
						Button("Import from Agents") { importing = true }
						Button("Add Server") { adding = true }.buttonStyle(.borderedProminent)
					}
					.navigationTitle("Servers")
					.toolbar { toolbar }
				}
			} else {
				HStack(spacing: 0) {
					List(selection: $store.selectedServer) {
						if !store.needsUser.isEmpty {
							SwiftUI.Section("Needs you") { ForEach(store.needsUser) { ServerListRow(server: $0) } }
						}
						SwiftUI.Section("Ready") { ForEach(store.servers.filter { $0.enabled && !$0.needsUser }) { ServerListRow(server: $0) } }
						let off = store.servers.filter { !$0.enabled }
						if !off.isEmpty { SwiftUI.Section("Off") { ForEach(off) { ServerListRow(server: $0) } } }
					}
					.listStyle(.sidebar)
					.frame(width: 240)
					Divider()
					NavigationStack {
						Group {
							if let name = store.selectedServer, store.servers.contains(where: { $0.name == name }) {
								ServerDetailView(name: name).id(name)
							} else {
								ContentUnavailableView("No server selected", systemImage: "server.rack")
							}
						}
						.toolbar { toolbar }
					}
					.frame(maxWidth: .infinity)
				}
			}
		}
		.sheet(isPresented: $adding) { AddServerSheet() }
		.sheet(isPresented: $importing) { ImportSheet() }
		.onAppear(perform: keepSelection)
		.onChange(of: store.servers) { keepSelection() }
	}

	@ToolbarContentBuilder private var toolbar: some ToolbarContent {
		ToolbarItemGroup {
			Button { importing = true } label: { Label("Import", systemImage: "square.and.arrow.down") }
				.help("Add servers you already use in Claude Code, Cursor, Codex, and others")
			Button { adding = true } label: { Label("Add Server", systemImage: "plus") }
				.help("Add an MCP server")
		}
	}

	/// Always show a server: the one that needs the user first, else the first in the list.
	private func keepSelection() {
		if let name = store.selectedServer, store.servers.contains(where: { $0.name == name }) { return }
		store.selectedServer = store.needsUser.first?.name ?? store.servers.first?.name
	}
}

/// One server in the list: icon, name, a lock when read-only, and a status dot. Status and tool count
/// are in the tooltip; actions are in the context menu.
private struct ServerListRow: View {
	@Environment(Store.self) private var store
	let server: Server
	@State private var confirmingRemove = false
	@State private var addingAccount = false

	private var loud: Bool { server.enabled && (server.needsUser || server.status == "error") }
	private var dot: Color { server.enabled ? server.color : Color.secondary.opacity(0.6) }

	var body: some View {
		HStack(spacing: 10) {
			ServerIcon(name: server.name, kind: server.kind, size: 24)
			Text(server.name).lineLimit(1)
			if server.readOnly { Image(systemName: "lock.fill").font(.caption2).foregroundStyle(.secondary) }
			Spacer(minLength: 4)
			if store.signingIn.contains(server.name) {
				ProgressView().controlSize(.mini)
			} else {
				Circle().fill(dot).frame(width: 7, height: 7)
			}
		}
		.padding(.vertical, 2)
		.opacity(server.enabled ? 1 : 0.55)
		.animation(Motion.quick, value: server.enabled)
		.help(tooltip)
		.tag(server.name)
		.contextMenu {
			if server.canSignIn { Button("Sign In…") { Task { await store.signIn(server.name) } } }
			Button(server.enabled ? "Turn Off" : "Turn On") { Task { await store.setEnabled(server.name, !server.enabled) } }
			if server.kind == "http" { Button("Add Another Account…") { addingAccount = true } }
			Button("Copy Name") { copy(server.name) }
			Divider()
			Button("Remove \(server.name)…", role: .destructive) { confirmingRemove = true }
		}
		.sheet(isPresented: $addingAccount) {
			AddServerSheet(prefillURL: server.url, prefillName: nextAccountName(), notePrompt: "Which account is this? e.g. Personal workspace")
		}
		.confirmationDialog("Remove \(server.name)?", isPresented: $confirmingRemove) {
			Button("Remove", role: .destructive) { Task { await store.removeServer(server.name) } }
		} message: {
			Text("Its tools and sign-in are deleted. Agents can no longer use it.")
		}
	}

	private var tooltip: String {
		let status = server.enabled ? server.statusText : "Off"
		guard let tools = server.tools, tools > 0, !loud else { return status }
		return "\(status) · \(plural(tools, "tool"))"
	}

	private func nextAccountName() -> String {
		let base = server.name.replacing(/-\d+$/, with: "")
		var n = 2
		while store.servers.contains(where: { $0.name == "\(base)-\(n)" }) { n += 1 }
		return "\(base)-\(n)"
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
