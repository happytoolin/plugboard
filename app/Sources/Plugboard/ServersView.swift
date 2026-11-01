import SwiftUI

/// Servers: every server across the page. Opening one splits the page, list on the left and the
/// server's page on the right, as in Mail; Back or Esc returns to the full list. Arriving on the page
/// always shows the full list.
struct ServersView: View {
	@Environment(Store.self) private var store

	/// The server whose page is open, while it still exists.
	private var open: String? {
		guard let name = store.selectedServer, store.servers.contains(where: { $0.name == name }) else { return nil }
		return name
	}

	var body: some View {
		NavigationStack {
			Group {
				if store.servers.isEmpty {
					ContentUnavailableView {
						Label("No servers yet", systemImage: "server.rack")
					} description: {
						Text("Add one, or import the ones your agents use.")
					} actions: {
						Button("Import from Agents") { store.sheet = .importServers }
						Button("Add Server") { store.sheet = .addServer }.buttonStyle(.borderedProminent)
					}
				} else if let name = open {
					HStack(spacing: 0) {
						list(wide: false).frame(width: 240)
						Divider()
						ServerDetailView(name: name).id(name).frame(maxWidth: .infinity)
					}
					.onExitCommand(perform: close)
				} else {
					list(wide: true)
				}
			}
			.navigationTitle(open ?? "Servers")
			.toolbar { toolbar }
		}
		.animation(Motion.standard, value: open == nil)
		// A removed server's page closes.
		.onChange(of: store.servers) { if store.selectedServer != nil, open == nil { store.selectedServer = nil } }
	}

	@ViewBuilder private func list(wide: Bool) -> some View {
		@Bindable var store = store
		let rows = List(selection: $store.selectedServer) {
			if !store.needsUser.isEmpty {
				SwiftUI.Section("Needs you") { ForEach(store.needsUser) { ServerListRow(server: $0, wide: wide) } }
			}
			SwiftUI.Section("Ready") { ForEach(store.servers.filter { $0.enabled && !$0.needsUser }) { ServerListRow(server: $0, wide: wide) } }
			let off = store.servers.filter { !$0.enabled }
			if !off.isEmpty { SwiftUI.Section("Off") { ForEach(off) { ServerListRow(server: $0, wide: wide) } } }
		}
		if wide { rows.listStyle(.inset) } else { rows.listStyle(.sidebar) }
	}

	private func close() {
		store.selectedServer = nil
	}

	@ToolbarContentBuilder private var toolbar: some ToolbarContent {
		if open != nil {
			ToolbarItem(placement: .navigation) {
				Button(action: close) { Label("All Servers", systemImage: "chevron.backward") }
					.help("Back to all servers (Esc)")
			}
		}
		ToolbarItemGroup {
			Button { store.sheet = .importServers } label: { Label("Import", systemImage: "square.and.arrow.down") }
				.help("Add servers you already use in Claude Code, Cursor, Codex, and others (⇧⌘I)")
			Button { store.sheet = .addServer } label: { Label("Add Server", systemImage: "plus") }
				.help("Add an MCP server (⌘N)")
		}
	}
}

/// One server in the list: icon, name, a lock when read-only, and a status dot. Across the full page
/// it also shows its note and its status or tool count; beside a server's page those move to the
/// tooltip. Actions are in the context menu.
private struct ServerListRow: View {
	@Environment(Store.self) private var store
	let server: Server
	var wide = false
	@State private var confirmingRemove = false
	@State private var addingAccount = false

	private var loud: Bool { server.enabled && (server.needsUser || server.status == "error") }
	private var dot: Color { server.enabled ? server.color : Color.secondary.opacity(0.6) }

	var body: some View {
		HStack(spacing: wide ? 12 : 10) {
			ServerIcon(name: server.name, kind: server.kind, size: wide ? 32 : 24)
			if wide {
				VStack(alignment: .leading, spacing: 1) {
					HStack(spacing: 5) {
						Text(server.name).fontWeight(.medium).lineLimit(1)
						lock
					}
					if let note = server.note, !note.isEmpty {
						Text(note).font(.callout).foregroundStyle(.secondary).lineLimit(1)
					}
				}
			} else {
				Text(server.name).lineLimit(1)
				lock
			}
			Spacer(minLength: 4)
			if wide {
				Text(summary).font(.callout).foregroundStyle(loud ? server.color : .secondary).lineLimit(1)
			}
			if store.signingIn.contains(server.name) {
				ProgressView().controlSize(.mini)
			} else {
				Circle().fill(dot).frame(width: 7, height: 7)
			}
		}
		.padding(.vertical, wide ? 4 : 2)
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

	@ViewBuilder private var lock: some View {
		if server.readOnly { Image(systemName: "lock.fill").font(.caption2).foregroundStyle(.secondary).help("Read-only") }
	}

	private var tooltip: String {
		let status = server.enabled ? server.statusText : "Off"
		guard let tools = server.tools, tools > 0, !loud else { return status }
		return "\(status) · \(plural(tools, "tool"))"
	}

	/// What the full-width row says on the right: the problem when there is one, else the tool count.
	private var summary: String {
		if !server.enabled { return "Off" }
		if loud { return server.statusText }
		if let tools = server.tools, tools > 0 { return plural(tools, "tool") }
		return server.statusText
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
