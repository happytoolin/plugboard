import SwiftUI

/// Servers: every server across the page. Opening one shows its page in the list's place, fading in
/// over the list; Back in the toolbar (⌘[) or Esc fades it out to reveal the list. Nothing slides.
/// Arriving from the sidebar always shows the list.
struct ServersView: View {
	@Environment(Store.self) private var store

	/// The server whose page is open, while it still exists.
	private var open: String? {
		guard let name = store.selectedServer, store.servers.contains(where: { $0.name == name }) else { return nil }
		return name
	}

	// No NavigationStack here: one nested in the window's split view draws a toolbar background of its
	// own, which doesn't line up with the sidebar. The window's toolbar takes the title and the buttons.
	var body: some View {
		ZStack {
			if store.servers.isEmpty {
				NoServers()
			} else if let name = open {
				// On top, so it fades in over the list and out to reveal it: one of the two is always
				// opaque underneath, and the change never shows through to an empty window.
				ServerDetailView(name: name)
					.id(name)
					.zIndex(1)
					.transition(.opacity)
			} else {
				list.transition(.identity)
			}
		}
		.animation(Motion.page, value: open)
		.navigationTitle(open.map(store.title(of:)) ?? "Servers")
		.toolbar { toolbar }
		.onExitCommand(perform: open == nil ? nil : { close() })
		// A removed server's page closes.
		.onChange(of: store.servers) { if store.selectedServer != nil, open == nil { store.selectedServer = nil } }
	}

	/// The groups in the order they matter, each as many columns wide as the window has room for.
	private var list: some View {
		let usage = store.usage
		return RowsPage {
			ForEach(Server.Group.allCases) { group in
				let servers = store.servers.filter { $0.group == group }
				if !servers.isEmpty {
					RowsSection(title: group.rawValue, trailing: group == .ready && !usage.isEmpty ? "Calls in the last 24 hours" : nil) {
						LazyVGrid(columns: [GridItem(.adaptive(minimum: 360), spacing: 32)], alignment: .leading, spacing: 0) {
							ForEach(servers) { ServerRow(server: $0, use: usage[$0.name]).pageRow() }
						}
					}
				}
			}
		}
		// How much each was used, fresh while the list is open.
		.task {
			while !Task.isCancelled {
				await store.loadActivityStats()
				try? await Task.sleep(for: .seconds(60))
			}
		}
	}

	/// Esc: back to the list, whichever way the page was reached.
	private func close() {
		store.go(to: Place(page: .servers))
	}

	@ToolbarContentBuilder private var toolbar: some ToolbarContent {
		ToolbarItemGroup {
			Button { store.sheet = .importServers } label: { Label("Import", systemImage: "square.and.arrow.down") }
				.help("Add servers you already use in Claude Code, Cursor, Codex, and others (⇧⌘I)")
			Button { store.sheet = .addServer } label: { Label("Add Server", systemImage: "plus") }
				.help("Add an MCP server (⌘N)")
		}
	}
}

/// Before the first server: where they can come from, the quickest way first.
private struct NoServers: View {
	@Environment(Store.self) private var store

	var body: some View {
		ContentUnavailableView {
			Label {
				Text("No servers yet").foregroundStyle(Color.primary)
			} icon: {
				Image(systemName: "server.rack")
			}
		} description: {
			Text("Bring over the MCP servers your agents already use, or add one yourself.")
		} actions: {
			VStack(spacing: 14) {
				HStack(spacing: 10) {
					Button("Add Server…") { store.sheet = .addServer }
					Button("Import from Agents…") { store.sheet = .importServers }.buttonStyle(.borderedProminent)
				}
				.controlSize(.large)
				.fixedSize()
				Button("Find one in Discover") { store.navigate(to: .discover(nil)) }.buttonStyle(.link)
			}
		}
	}
}

/// Asks for a secret a server is missing. The value goes to the vault and the server connects again.
struct SecretSheet: View {
	@Environment(Store.self) private var store
	@Environment(\.dismiss) private var dismiss
	let server: Server
	@State private var value = ""
	@State private var saving = false

	private var name: String { server.missingSecrets?.first ?? "" }

	/// What the value looks like, as far as its name tells: the name itself is in the title already.
	static func example(_ name: String) -> String {
		let name = name.uppercased()
		if name.contains("DATABASE_URL") || name.contains("POSTGRES") { return "postgres://user:password@host/database" }
		if name.hasSuffix("URL") || name.hasSuffix("URI") { return "https://…" }
		if name.contains("TOKEN") { return "Paste the token" }
		if name.contains("KEY") { return "Paste the key" }
		if name.contains("PASSWORD") { return "Type the password" }
		return "Paste the value"
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 16) {
			HStack(spacing: 12) {
				ServerIcon(name: server.name, kind: server.kind, size: 40)
				VStack(alignment: .leading, spacing: 2) {
					Text("\(server.displayName) needs \(name)").font(.headline)
					Text("Plugboard keeps it in its vault, encrypted with a key in your login keychain.")
						.font(.callout)
						.foregroundStyle(.secondary)
						.fixedSize(horizontal: false, vertical: true)
				}
			}
			SecureField(name, text: $value, prompt: Text(Self.example(name))).textFieldStyle(.roundedBorder).labelsHidden()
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
				.buttonStyle(.borderedProminent)
				.disabled(value.isEmpty || saving)
			}
		}
		.padding(20)
		.frame(width: 420)
	}
}
