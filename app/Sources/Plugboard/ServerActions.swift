import SwiftUI

/// The button that gets a server working: sign in, set its secret, try again, change its address, or
/// turn it on. The same one in the Servers list, on Overview, and on the server's page, so each
/// problem has one way out wherever it shows. Nothing when the server needs nothing.
struct ServerFixButton: View {
	@Environment(Store.self) private var store
	let server: Server
	/// On the server's own page: large, prominent, and with a second way out where there is one.
	var large = false
	@State private var askingSecret = Gallery.hooks?.secret ?? false
	@State private var changingURL = false

	var body: some View {
		HStack(spacing: 8) { buttons }
			// The words beside it give way first.
			.fixedSize()
			.controlSize(large ? .large : .regular)
			.sheet(isPresented: $askingSecret) { SecretSheet(server: server) }
			.sheet(isPresented: $changingURL) { URLSheet(server: server) }
	}

	@ViewBuilder private var buttons: some View {
		if !server.enabled {
			main("Turn On") { await store.setEnabled(server.name, true) }
		} else if store.signingIn.contains(server.name) {
			ProgressView().controlSize(.small)
			if let page = store.signInPages[server.name] {
				Button("Open Page Again") { NSWorkspace.shared.open(page) }
					.help("Open the sign-in page in your browser again")
			}
		} else if store.retrying.contains(server.name) {
			ProgressView().controlSize(.small)
			if large { Text("Trying again…").foregroundStyle(.secondary) }
		} else if server.canSignIn {
			main(server.status == "auth-expired" ? "Sign In Again" : "Sign In") { await store.signIn(server.name) }
		} else if server.status == "needs-secret" {
			main("Set Secret…") { askingSecret = true }
		} else if let trouble = server.trouble {
			if trouble.address, server.kind == "http" {
				if large { Button("Try Again") { Task { await store.retry(server.name) } } }
				main("Change URL…") { changingURL = true }
			} else {
				main("Try Again") { await store.retry(server.name) }
			}
		}
	}

	@ViewBuilder private func main(_ title: String, _ action: @escaping @MainActor () async -> Void) -> some View {
		let button = Button(title) { Task { await action() } }.accessibilityLabel("\(title.replacing("…", with: "")), \(server.displayName)")
		if large { button.buttonStyle(.borderedProminent) } else { button }
	}
}

/// One server as a row: icon, name, what is true of it right under the name, how much it was used, the
/// button that fixes it, and a chevron, since a click opens its page. More in the context menu.
struct ServerRow: View {
	@Environment(Store.self) private var store
	let server: Server
	var use: ServerUse?
	@State private var confirmingRemove = false
	@State private var addingAccount = false

	private var signingIn: Bool { store.signingIn.contains(server.name) }

	var body: some View {
		HStack(spacing: 10) {
			Button(action: open) {
				HStack(spacing: 12) {
					ServerIcon(name: server.name, kind: server.kind, size: 32)
						.saturation(server.enabled ? 1 : 0)
						.opacity(server.enabled ? 1 : 0.6)
					VStack(alignment: .leading, spacing: 2) {
						Text(server.displayName).fontWeight(.medium).foregroundStyle(server.enabled ? .primary : .secondary)
						detail.font(.callout)
					}
					.lineLimit(1)
					Spacer(minLength: 8)
					// One that can't be used has more to say with this room.
					if let use, use.calls > 0, server.group == .ready {
						Text(plural(use.calls, "call")).font(.callout).monospacedDigit().foregroundStyle(.secondary)
					}
				}
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.help(tooltip)
			ServerFixButton(server: server)
			Button(action: open) {
				Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary).contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.accessibilityHidden(true)
		}
		.animation(Motion.quick, value: server.enabled)
		.contextMenu {
			if server.canSignIn, !signingIn { Button("Sign In…") { Task { await store.signIn(server.name) } } }
			if server.enabled { Button("Reconnect") { Task { await store.retry(server.name) } } }
			Button(server.enabled ? "Turn Off" : "Turn On") { Task { await store.setEnabled(server.name, !server.enabled) } }
			if server.kind == "http" { Button("Add Another Account…") { addingAccount = true } }
			Button("Copy ID") { copy(server.name) }
			Divider()
			Button("Remove \(server.displayName)…", role: .destructive) { confirmingRemove = true }
		}
		.sheet(isPresented: $addingAccount) { AddAccountSheet(server: server) }
		.modifier(RemoveServerDialog(server: server, asking: $confirmingRemove))
	}

	/// What needs doing, in its color; else its tools, whether it only reads, and the user's note.
	@ViewBuilder private var detail: some View {
		switch server.group {
		case .needsYou:
			StatusLabel(text: signingIn ? "Waiting for your browser" : server.status == "needs-secret" ? "Needs \(server.missingText)" : server.statusText, color: server.color, prominent: !signingIn)
		case .connecting:
			HStack(spacing: 6) {
				ProgressView().controlSize(.mini)
				Text("Loading tools…").foregroundStyle(.secondary)
			}
		case .ready, .off:
			let parts = [server.toolsText, server.readOnly ? "Read-only" : nil, server.note.flatMap { $0.isEmpty ? nil : $0 }].compactMap { $0 }
			Text(parts.isEmpty ? (server.enabled ? "No tools" : "No tools loaded yet") : parts.joined(separator: " · ")).foregroundStyle(.secondary)
		}
	}

	private var tooltip: String {
		var lines = [server.enabled ? server.statusText : "Off: agents don’t see it"]
		if let trouble = server.trouble { lines.append(trouble.detail) }
		if let note = server.note, !note.isEmpty { lines.append(note) }
		if let use, use.calls > 0 { lines.append("\(plural(use.calls, "call")) in the last 24 hours\(use.failed > 0 ? ", \(use.failed.formatted()) failed" : "")") }
		return lines.joined(separator: "\n")
	}

	private func open() {
		store.go(to: Place(page: .servers, server: server.name))
	}
}

/// Asks before a server is removed, and says what goes with it.
struct RemoveServerDialog: ViewModifier {
	@Environment(Store.self) private var store
	let server: Server
	@Binding var asking: Bool

	func body(content: Content) -> some View {
		content.confirmationDialog("Remove \(server.displayName)?", isPresented: $asking) {
			Button("Remove", role: .destructive) { Task { await store.removeServer(server.name) } }
		} message: {
			Text("Its tools and sign-in are deleted. Agents can no longer use it.")
		}
	}
}

/// The same server once more, for another account, under a free name: linear → linear-2 → linear-3.
struct AddAccountSheet: View {
	@Environment(Store.self) private var store
	let server: Server

	var body: some View {
		AddServerSheet(prefillURL: server.url, prefillName: name, notePrompt: "Which account is this? e.g. Personal workspace")
	}

	private var name: String {
		let base = server.name.replacing(/-\d+$/, with: "")
		var n = 2
		while store.server(named: "\(base)-\(n)") != nil { n += 1 }
		return "\(base)-\(n)"
	}
}

/// A new address for a server that moved. It keeps its name, note, and rules; what the change costs is
/// said before it is made.
struct URLSheet: View {
	@Environment(Store.self) private var store
	@Environment(\.dismiss) private var dismiss
	let server: Server
	@State private var url: String
	@State private var saving = false
	/// The user said the saved key may go to the new host.
	@State private var sendKey = false
	@State private var error: String? = Gallery.hooks?.sheetError

	init(server: Server) {
		self.server = server
		// Where the server says it moved to is most likely the answer; the user still has to save it.
		_url = State(initialValue: server.trouble?.movedTo ?? server.url ?? "")
	}

	private var trimmed: String { url.trimmingCharacters(in: .whitespacesAndNewlines) }
	private var valid: Bool {
		guard let parsed = URL(string: trimmed), let scheme = parsed.scheme?.lowercased() else { return false }
		return ["http", "https"].contains(scheme) && parsed.host()?.isEmpty == false && trimmed != server.url
	}

	private var ready: Bool { valid && (handover == nil || sendKey) }

	/// The new and the old host, when a saved key would change hands: whoever runs the new one can use it.
	private var handover: (new: String, old: String)? {
		guard valid, server.keyHeaders?.isEmpty == false, let new = URL(string: trimmed)?.host()?.lowercased(), let old = server.url.flatMap(URL.init(string:))?.host()?.lowercased(), new != old else { return nil }
		return (shortened(new, to: 80), shortened(old, to: 80))
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 16) {
			HStack(spacing: 12) {
				ServerIcon(name: server.name, kind: server.kind, size: 40)
				VStack(alignment: .leading, spacing: 2) {
					Text("Change the URL of \(server.displayName)").font(.headline)
					Text("Its note, rules, and turned-off tools stay.").font(.callout).foregroundStyle(.secondary)
				}
			}
			VStack(alignment: .leading, spacing: 8) {
				TextField("URL", text: $url, prompt: Text("https://mcp.example.com/mcp")).textFieldStyle(.roundedBorder).labelsHidden().onSubmit(save)
				Text("A sign-in belongs to the old address, so you may need to sign in again.")
					.font(.callout)
					.foregroundStyle(.secondary)
					.fixedSize(horizontal: false, vertical: true)
			}
			if let handover {
				VStack(alignment: .leading, spacing: 8) {
					Label("Its key goes to a different site", systemImage: "key.fill").font(.headline).foregroundStyle(.orange)
					Text("You saved this key for \(handover.old). Whoever runs \(handover.new) will be able to use it.")
						.fixedSize(horizontal: false, vertical: true)
					Toggle("Send the key to \(handover.new)", isOn: $sendKey)
				}
				.padding(12)
				.frame(maxWidth: .infinity, alignment: .leading)
				.background(.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
			}
			if let error {
				Label(error, systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(.red).textSelection(.enabled)
			}
			HStack {
				Spacer()
				Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
				Button(saving ? "Saving…" : "Change URL", action: save)
					.keyboardShortcut(.defaultAction)
					.buttonStyle(.borderedProminent)
					.disabled(!ready || saving)
			}
		}
		.padding(20)
		.frame(width: 480)
		// A yes is for the address it was said about.
		.onChange(of: handover?.new) { sendKey = false }
	}

	private func save() {
		guard ready, !saving else { return }
		saving = true
		Task {
			error = await store.setURL(server.name, trimmed)
			saving = false
			if error == nil { dismiss() }
		}
	}
}
