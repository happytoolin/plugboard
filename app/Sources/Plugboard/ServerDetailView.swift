import SwiftUI

/// One server, every control in one place, laid out like a System Settings pane: what it is and
/// its state, who may use it, what it connects to, each tool with its own switch and approval
/// level, and Remove on its own at the end.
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
		return Form {
			Section { header(server) }

			Section {
				Toggle(isOn: Binding(get: { server.enabled }, set: { on in Task { await store.setEnabled(name, on) } })) {
					Text("On")
					Text(server.enabled ? "Agents can use this server." : "Agents don’t see this server. Nothing is deleted.")
				}
				Toggle(isOn: Binding(get: { server.readOnly }, set: { on in Task { await store.setReadOnly(name, on) } })) {
					Text("Read-only")
					Text("Tools the server marks read-only run. Anything else asks you first, call by call.")
				}
				TextField(text: $note, prompt: Text("Which account this is, or how to treat it")) {
					Text("Note for agents")
				}
				.onSubmit { Task { await store.setNote(name, note) } }
				if note != (server.note ?? "") {
					HStack {
						Spacer()
						Button("Revert") { note = server.note ?? "" }
						Button("Save Note") { Task { await store.setNote(name, note) } }.keyboardShortcut(.defaultAction)
					}
				}
			} header: {
				Text("Access")
			}

			Section("Connection") {
				if let target = server.url ?? server.command {
					LabeledContent("Connects to") {
						Text(target).font(.callout.monospaced()).textSelection(.enabled).lineLimit(1).truncationMode(.middle).help(target)
					}
				}
				LabeledContent("Kind", value: server.kind == "stdio" ? "Local command" : "Remote server")
				if let era = server.era {
					LabeledContent("Protocol", value: era.era == "modern" ? "MCP \(era.protocolVersion)" : "MCP \(era.protocolVersion) (older)")
				}
				if server.kind == "http" {
					LabeledContent {
						Button("Add Another Account…") { addingAccount = true }
					} label: {
						Text("More accounts")
						Text("Connect a second \(name) account, workspace, or project as its own server.")
					}
				}
			}

			if let review = store.reviews[name], review.total > 0 {
				Section {
					Text(review.summary)
					ForEach(review.suggestions) { suggestion in
						LabeledContent {
							Button("Apply") { Task { await store.applySuggestions(name, ids: [suggestion.id]) } }
						} label: {
							Label(suggestion.text, systemImage: "lightbulb")
								.labelStyle(SuggestionLabelStyle())
						}
					}
					if review.suggestions.count > 1 {
						HStack {
							Spacer()
							Button("Apply All \(review.suggestions.count)") { Task { await store.applySuggestions(name) } }
						}
					}
				} header: {
					Text("Safety review")
				} footer: {
					Text("Plugboard reads each tool’s labels and looks for what they miss: tools that run any code, SQL, or command, and tools that may reveal secrets. Suggestions only make things stricter.")
						.multilineTextAlignment(.leading)
						.frame(maxWidth: .infinity, alignment: .leading)
						.foregroundStyle(.secondary)
				}
			}

			Section {
				if tools.isEmpty {
					HStack(spacing: 8) {
						if !server.needsUser { ProgressView().controlSize(.small) }
						Text(server.needsUser ? "Sign in or fix the server to see its tools." : "Loading tools…").foregroundStyle(.secondary)
					}
				} else if shown.isEmpty {
					Text("No tools match “\(query)”.").foregroundStyle(.secondary)
				}
				ForEach(shown) { tool in
					ToolRow(tool: tool, server: name)
				}
			} header: {
				HStack(alignment: .firstTextBaseline) {
					Text("Tools")
					if !tools.isEmpty {
						Text("\(tools.filter(\.on).count.formatted()) of \(tools.count.formatted()) on")
							.foregroundStyle(.secondary)
							.contentTransition(.numericText())
					}
					Spacer()
					Menu {
						Button("Turn All On") { Task { await store.setTools(allOffPatterns(server), server: name, on: true) } }
							.disabled((server.disabledTools ?? []).isEmpty)
						Button("Turn All Off") { Task { await store.setTools([server.toolPrefix + "*"], server: name, on: false) } }
					} label: {
						Image(systemName: "ellipsis.circle")
					}
					.menuStyle(.borderlessButton)
					.menuIndicator(.hidden)
					.fixedSize()
					.help("Turn every tool on or off")
				}
			}

			Section {
				HStack {
					Text("Its tools, settings, and sign-in are deleted.").foregroundStyle(.secondary)
					Spacer()
					Button("Remove \(name)…", role: .destructive) { confirmingRemove = true }
				}
			}
		}
		.formStyle(.grouped)
		.searchable(text: $query, placement: .toolbar, prompt: "Filter tools")
		.sheet(isPresented: $addingAccount) {
			AddServerSheet(prefillURL: server.url, prefillName: nextName(), notePrompt: "Which account is this? e.g. Personal workspace")
		}
		.sheet(isPresented: $askingSecret) { SecretSheet(server: server) }
		.confirmationDialog("Remove \(name)?", isPresented: $confirmingRemove) {
			Button("Remove", role: .destructive) {
				Task {
					await store.removeServer(name)
					store.highlight(nil)
				}
			}
		} message: {
			Text("Its tools and sign-in are deleted. Agents can no longer use it.")
		}
	}

	/// The top card: icon, name, state, and the one thing to do when the server needs the user.
	private func header(_ server: Server) -> some View {
		HStack(alignment: .center, spacing: 14) {
			ServerIcon(name: server.name, kind: server.kind, size: 56)
			VStack(alignment: .leading, spacing: 4) {
				HStack(spacing: 6) {
					Text(server.name).font(.title2.weight(.semibold)).lineLimit(2)
					if server.readOnly {
						Image(systemName: "lock.fill").foregroundStyle(.secondary).help("Read-only")
					}
				}
				if let note = server.note, !note.isEmpty {
					Text(note).foregroundStyle(.secondary)
				}
				HStack(spacing: 6) {
					StatusLabel(text: server.enabled ? server.statusText : "Off", color: server.enabled ? server.color : .secondary, prominent: server.needsUser || server.status == "error")
					if let total = server.tools, total > 0 {
						Text("·").foregroundStyle(.tertiary)
						Text(plural(total, "tool")).foregroundStyle(.secondary)
					}
				}
				if server.enabled, server.needsUser || server.status == "error", let message = server.message, !message.isEmpty {
					Text(message.prefix(1).uppercased() + message.dropFirst())
						.font(.callout)
						.foregroundStyle(.secondary)
						.textSelection(.enabled)
				}
			}
			Spacer(minLength: 12)
			if store.signingIn.contains(name) {
				HStack(spacing: 8) {
					ProgressView().controlSize(.small)
					Text("Waiting for the browser…").font(.callout).foregroundStyle(.secondary)
				}
			} else if server.canSignIn {
				Button(server.status == "auth-expired" ? "Sign In Again" : "Sign In") { Task { await store.signIn(name) } }
					.buttonStyle(.borderedProminent)
					.controlSize(.large)
			} else if server.status == "needs-secret" {
				Button("Set Secret…") { askingSecret = true }.buttonStyle(.borderedProminent).controlSize(.large)
			}
		}
		.padding(.vertical, 6)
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

/// A tool: its name and what it does, its hints, then its approval level and its switch, trailing
/// like every switch in Settings. The tool id is in the tooltip and the context menu.
private struct ToolRow: View {
	@Environment(Store.self) private var store
	let tool: ToolInfo
	let server: String

	var body: some View {
		LabeledContent {
			HStack(spacing: 10) {
				if tool.on { PolicyMenu(tool: tool, server: server) }
				Toggle("", isOn: Binding(get: { tool.on }, set: { on in Task { await store.setTools([tool.id], server: server, on: on) } }))
					.labelsHidden()
					.toggleStyle(.switch)
					.controlSize(.small)
					.help(tool.on ? "Turn off: agents won’t see this tool" : tool.offBy.map { "Off by the pattern \($0)" } ?? "Turn on")
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				HStack(spacing: 8) {
					Text(tool.title ?? tool.name)
					if tool.destructive {
						Label("Changes data", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
					} else if tool.readOnly {
						Label("Reads only", systemImage: "eye").foregroundStyle(.secondary)
					}
					if let offBy = tool.offBy, offBy.contains("*") {
						Label("Off by \(offBy)", systemImage: "line.3.horizontal.decrease").foregroundStyle(.secondary)
					}
					ForEach(tool.flags ?? [], id: \.self) { flag in
						switch flag.type {
						case "anything": Label("Can do anything", systemImage: "exclamationmark.octagon").foregroundStyle(.red).help(flag.text)
						case "secrets": Label("May reveal secrets", systemImage: "key").foregroundStyle(.orange).help(flag.text)
						default: Label("Label may be wrong", systemImage: "questionmark.circle").foregroundStyle(.secondary).help(flag.text)
						}
					}
				}
				.labelStyle(HintLabelStyle())
				if !tool.description.isEmpty {
					Text(tool.description).font(.callout).foregroundStyle(.secondary).lineLimit(2)
				}
			}
			.help(tool.id)
		}
		.opacity(tool.on ? 1 : 0.5)
		.animation(Motion.quick, value: tool.on)
		.contextMenu {
			Button("Copy Tool ID") { copy(tool.id) }
			Button(tool.on ? "Turn Off" : "Turn On") { Task { await store.setTools([tool.id], server: server, on: !tool.on) } }
		}
	}
}

/// A suggestion: a lightbulb in the accent color, then the text, aligned to its first line.
private struct SuggestionLabelStyle: LabelStyle {
	func makeBody(configuration: Configuration) -> some View {
		HStack(alignment: .firstTextBaseline, spacing: 8) {
			configuration.icon.foregroundStyle(.tint)
			configuration.title.fixedSize(horizontal: false, vertical: true)
		}
	}
}

/// A small inline hint after a tool's name: glyph and word, in caption size.
private struct HintLabelStyle: LabelStyle {
	func makeBody(configuration: Configuration) -> some View {
		HStack(spacing: 3) {
			configuration.icon
			configuration.title
		}
		.font(.caption)
	}
}

/// What happens when an agent calls the tool: allowed, asked, or denied, and why. Quiet when the
/// tool is allowed; colored only when it is not.
private struct PolicyMenu: View {
	@Environment(Store.self) private var store
	let tool: ToolInfo
	let server: String

	private static let words = ["allow": "Allowed", "ask": "Asks first", "deny": "Blocked"]
	private static let colors: [String: Color] = ["allow": .secondary, "ask": .orange, "deny": .red]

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
			Text(Self.words[tool.policy.level] ?? tool.policy.level)
				.foregroundStyle(Self.colors[tool.policy.level] ?? .secondary)
				.fontWeight(tool.rule != nil ? .medium : .regular)
		}
		.menuStyle(.borderlessButton)
		.menuIndicator(.visible)
		.fixedSize()
		.help(tool.rule != nil ? "Set for this tool (\(tool.policy.reason))" : "Default: \(tool.policy.reason)")
	}
}
