import SwiftUI

/// One server, every control in one place, laid out like a System Settings pane: what it is and
/// its state, who may use it, what it connects to, each tool with its own switch and approval
/// level, and Remove on its own at the end. Short labels on the page; explanations in tooltips.
struct ServerDetailView: View {
	@Environment(Store.self) private var store
	let name: String
	@State private var query = ""
	/// How many tools are listed. A form makes every row at once, each with a switch and a menu, so
	/// a server with thousands of tools opens 50 at a time (and the filter searches them all). Zero
	/// until the rest of the page is on screen, so the page appears at once and the tools follow.
	@State private var toolLimit = 0
	@State private var note = ""
	@State private var addingAccount = false
	@State private var confirmingRemove = false
	@State private var askingSecret = Gallery.hooks?.secret ?? false

	private var server: Server? { store.server(named: name) }

	var body: some View {
		Group {
			if let server {
				content(server)
			} else {
				ContentUnavailableView("No server named \(name)", systemImage: "questionmark.circle")
			}
		}
		.navigationTitle(server?.displayName ?? name)
		// Before the first frame, so the field doesn't fill in while the page comes in.
		.onAppear {
			note = server?.note ?? ""
			// Opened from a search for one of its tools: show that tool.
			if let filter = store.pendingToolFilter {
				query = filter
				store.pendingToolFilter = nil
			}
		}
		.task {
			// One frame later, so the rest of the page is drawn first.
			try? await Task.sleep(for: .milliseconds(16))
			toolLimit = 50
			await store.loadTools(name)
		}
	}

	private func content(_ server: Server) -> some View {
		let tools = store.tools[name] ?? []
		let shown = query.isEmpty ? tools : tools.filter { $0.name.localizedCaseInsensitiveContains(query) || $0.description.localizedCaseInsensitiveContains(query) }
		return Form {
			Section { header(server) }

			Section {
				Toggle("On", isOn: Binding(get: { server.enabled }, set: { on in Task { await store.setEnabled(name, on) } }))
					.help(server.enabled ? "Agents can use this server." : "Agents don’t see this server. Nothing is deleted.")
				Toggle("Read-only", isOn: Binding(get: { server.readOnly }, set: { on in Task { await store.setReadOnly(name, on) } }))
					.help("Tools the server marks read-only run. Anything else asks you first, call by call.")
				TextField(text: $note, prompt: Text("For agents")) {
					Text("Note")
				}
				.help("Agents read this: which account it is, or how careful to be.")
				.onSubmit { Task { await store.setNote(name, note) } }
				if note != (server.note ?? "") {
					HStack {
						Spacer()
						Button("Revert") { note = server.note ?? "" }
						Button("Save Note") { Task { await store.setNote(name, note) } }.keyboardShortcut(.defaultAction)
					}
				}
			}

			Section {
				if let target = server.url ?? server.command {
					LabeledContent(server.kind == "stdio" ? "Runs" : "URL") {
						Text(target).font(.callout.monospaced()).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
							.help(server.era.map { "\(target)\nMCP \($0.protocolVersion)" } ?? target)
					}
				}
				if server.kind == "http" {
					LabeledContent("Accounts") {
						Button("Add Another…") { addingAccount = true }
							.help("Connect a second \(server.displayName) account, workspace, or project as its own server.")
					}
				}
			}

			if let review = store.reviews[name], review.total > 0 {
				Section {
					Text(shortened(review.summary, to: 1_000)).lineLimit(4)
					// The first 10: each has a button, and a big server can have hundreds. Apply All covers the rest.
					ForEach(review.suggestions.prefix(10)) { suggestion in
						LabeledContent {
							Button("Apply") { Task { await store.applySuggestions(name, ids: [suggestion.id]) } }
						} label: {
							Label(shortened(suggestion.text, to: 600), systemImage: "lightbulb")
								.labelStyle(SuggestionLabelStyle())
						}
					}
					if review.suggestions.count > 1 {
						HStack {
							if review.suggestions.count > 10 { Text("And \((review.suggestions.count - 10).formatted()) more.").foregroundStyle(.secondary) }
							Spacer()
							Button("Apply All \(review.suggestions.count)") { Task { await store.applySuggestions(name) } }
						}
					}
				} header: {
					Text("Safety review")
						.help("Plugboard reads each tool’s labels and looks for what they miss: tools that run any code, SQL, or command, and tools that may reveal secrets. Suggestions only make things stricter.")
				}
			}

			if let skills = store.skills[name], !skills.isEmpty {
				Section {
					ForEach(skills) { skill in SkillRow(skill: skill) }
				} header: {
					Text("Skills")
						.help("Instructions for a task, with files, that \(server.displayName) publishes. Agents find them with search and load them when they need one; Plugboard checks each file against the server’s list and tells agents where it came from.")
				}
			}

			let eventTypes = store.eventTypes.filter { $0.server == name }
			let subscriptions = store.eventSubscriptions.filter { $0.server == name }
			if !eventTypes.isEmpty || !subscriptions.isEmpty {
				Section {
					ForEach(eventTypes) { type in
						EventTypeRow(type: type, subscription: subscriptions.first { $0.name == type.name && $0.arguments.isEmpty })
					}
					// Ones with arguments (made with plug events follow, or by an agent): each on its own row.
					ForEach(subscriptions.filter { sub in !sub.arguments.isEmpty || !eventTypes.contains(where: { $0.name == sub.name }) }) { subscription in
						EventSubscriptionRow(subscription: subscription)
					}
				} header: {
					Text("Events")
						.help("Things \(server.displayName) can tell Plugboard about as they happen. Turn one on and Plugboard checks for new ones in the background, keeps them for agents, and shows each as a notification.")
				}
			}

			Section {
				if let error = store.toolsError[name], tools.isEmpty {
					LoadFailure(title: "Couldn’t load the tools", detail: error) { await store.loadTools(name) }
				} else if tools.isEmpty {
					HStack(spacing: 8) {
						if !server.needsUser { ProgressView().controlSize(.small) }
						Text(server.needsUser ? "Sign in to see its tools." : "Loading…").foregroundStyle(.secondary)
					}
				} else if shown.isEmpty {
					Text("No tools match “\(query)”.").foregroundStyle(.secondary)
				}
				ForEach(shown.prefix(toolLimit)) { tool in
					ToolRow(tool: tool, server: name)
				}
				if toolLimit > 0, shown.count > toolLimit {
					HStack {
						Text("Showing \(toolLimit.formatted()) of \(shown.count.formatted()). Filter to find one.").foregroundStyle(.secondary)
						Spacer()
						Button("Show \(min(50, shown.count - toolLimit)) More") { toolLimit += 50 }
					}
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
					Spacer()
					Button("Remove \(server.displayName)…", role: .destructive) { confirmingRemove = true }
				}
			}
		}
		.formStyle(.grouped)
		.blurUnderToolbar()
		.searchable(text: $query, placement: .toolbar, prompt: "Filter tools")
		.onChange(of: query) { toolLimit = 50 }
		.sheet(isPresented: $addingAccount) {
			AddServerSheet(prefillURL: server.url, prefillName: nextName(), notePrompt: "Which account is this? e.g. Personal workspace")
		}
		.sheet(isPresented: $askingSecret) { SecretSheet(server: server) }
		.confirmationDialog("Remove \(server.displayName)?", isPresented: $confirmingRemove) {
			Button("Remove", role: .destructive) {
				Task { await store.removeServer(name) }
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
					Text(server.displayName).font(.title2.weight(.semibold)).lineLimit(2)
					if server.readOnly {
						Image(systemName: "lock.fill").foregroundStyle(.secondary).help("Read-only")
					}
				}
				HStack(spacing: 6) {
					StatusLabel(text: server.enabled ? server.statusText : "Off", color: server.enabled ? server.color : .secondary, prominent: server.needsUser || server.status == "error")
					if let total = server.tools, total > 0 {
						Text("·").foregroundStyle(.tertiary)
						Text(plural(total, "tool")).foregroundStyle(.secondary)
					}
				}
				// "Needs sign-in" already says it; other problems need their message.
				if server.enabled, !server.canSignIn, server.needsUser || server.status == "error", let message = server.message, !message.isEmpty {
					Text(message.prefix(1).uppercased() + message.dropFirst())
						.font(.callout)
						.foregroundStyle(.secondary)
						.textSelection(.enabled)
				}
			}
			Spacer(minLength: 12)
			if store.signingIn.contains(name) {
				ProgressView().controlSize(.small).help("Waiting for the browser")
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

/// An event type: its switch follows it with no arguments; the menu says what happens with each event.
private struct EventTypeRow: View {
	@Environment(Store.self) private var store
	let type: EventTypeInfo
	let subscription: EventSubscriptionInfo?

	var body: some View {
		let needs = type.requiredArguments
		LabeledContent {
			HStack(spacing: 8) {
				if let subscription, subscription.enabled { EventActions(subscription: subscription) }
				Toggle("", isOn: Binding(get: { subscription?.enabled == true }, set: { on in Task { await store.follow(type, on) } }))
					.labelsHidden()
					.toggleStyle(.switch)
					.disabled(!type.followable || (subscription == nil && !needs.isEmpty))
					.help(!type.followable ? "\(type.server) sends this only to an address on the internet (webhooks), which Plugboard doesn’t have." : !needs.isEmpty && subscription == nil ? "It needs \(needs.joined(separator: ", ")): plug events follow \(type.server) \(type.name) \(needs.map { "\($0)=…" }.joined(separator: " "))" : "Follow it")
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				Text(type.name)
				Text(subscription.flatMap(statusText) ?? type.description ?? "")
					.font(.caption)
					.foregroundStyle(subscription?.status == "stopped" || subscription?.status == "retrying" ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
					.lineLimit(3)
			}
		}
	}
}

/// A subscription with arguments: what it follows, its state, and its own switch and menu.
private struct EventSubscriptionRow: View {
	@Environment(Store.self) private var store
	let subscription: EventSubscriptionInfo

	var body: some View {
		LabeledContent {
			HStack(spacing: 8) {
				EventActions(subscription: subscription, canRemove: true)
				Toggle("", isOn: Binding(get: { subscription.enabled }, set: { on in Task { await store.change(subscription, enabled: on) } }))
					.labelsHidden()
					.toggleStyle(.switch)
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				Text("\(subscription.name) (\(subscription.argumentsText))")
				Text(statusText(subscription) ?? (subscription.createdBy == "user" ? "" : "Made by \(subscription.createdBy)"))
					.font(.caption)
					.foregroundStyle(.secondary)
					.lineLimit(3)
			}
		}
	}
}

/// What happens with each event: kept for agents always; a notification, and the user's command, by choice.
private struct EventActions: View {
	@Environment(Store.self) private var store
	let subscription: EventSubscriptionInfo
	var canRemove = false

	var body: some View {
		Menu {
			Toggle("Show a Notification", isOn: Binding(get: { subscription.notify }, set: { on in Task { await store.change(subscription, notify: on) } }))
			Toggle("Run My Event Command", isOn: Binding(get: { subscription.command }, set: { on in Task { await store.change(subscription, command: on) } }))
				.help("Runs the command set for server.event (plug event set server.event '<command>'), with the event as JSON on stdin.")
			Text("Agents can always read it with recentEvents().")
			if canRemove {
				Divider()
				Button("Stop Following", role: .destructive) { Task { await store.change(subscription, remove: true) } }
			}
		} label: {
			Image(systemName: subscription.notify ? "bell" : "bell.slash")
		}
		.menuStyle(.borderlessButton)
		.menuIndicator(.hidden)
		.fixedSize()
		.help("What happens with each event")
	}
}

/// A subscription's state in words, when there's something to say.
private func statusText(_ subscription: EventSubscriptionInfo) -> String? {
	if !subscription.enabled { return nil }
	switch subscription.status {
	case "stopped": return "Stopped: \(subscription.error ?? "the server ended it")."
	case "retrying": return "Trying again: \(subscription.error ?? "it failed")."
	case "starting": return "Starting…"
	default:
		if let last = subscription.lastEventAt { return "Following\(subscription.mode == "push" ? " live" : ""). Last event \(Date(timeIntervalSince1970: last / 1000).formatted(.relative(presentation: .named)))." }
		return "Following\(subscription.mode == "push" ? " live" : ""). No events yet."
	}
}

/// A skill: its name and what it's for, and whether Plugboard can check it or won't load it.
private struct SkillRow: View {
	let skill: SkillInfo

	var body: some View {
		LabeledContent {
			if skill.problem != nil {
				Text("Won’t Load").foregroundStyle(.orange)
			} else if !skill.verified {
				Text("Unchecked").foregroundStyle(.secondary).help("\(skill.server) generates this skill, so Plugboard can’t check its files against a list. Agents are told so when they load it.")
			} else if let files = skill.files {
				Text(plural(files, "file")).foregroundStyle(.secondary)
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				Text(skill.name)
				Text(skill.problem.map { "Plugboard won’t load it: \($0)." } ?? skill.description)
					.font(.caption)
					.foregroundStyle(.secondary)
					.lineLimit(3)
			}
		}
		.help(skill.uri)
		.contextMenu {
			Button("Copy URI") {
				NSPasteboard.general.clearContents()
				NSPasteboard.general.setString(skill.uri, forType: .string)
			}
		}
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
					Text(tool.title ?? tool.name).lineLimit(1)
					Group {
						if tool.destructive {
							Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).help("Changes data")
						} else if tool.readOnly {
							Image(systemName: "eye").foregroundStyle(.secondary).help("Reads only")
						}
						if let offBy = tool.offBy, offBy.contains("*") {
							Image(systemName: "line.3.horizontal.decrease").foregroundStyle(.secondary).help("Off by \(offBy)")
						}
						ForEach(Array((tool.flags ?? []).enumerated()), id: \.offset) { _, flag in
							switch flag.type {
							case "anything": Image(systemName: "exclamationmark.octagon").foregroundStyle(.red).help("Can do anything. \(flag.text)")
							case "secrets": Image(systemName: "key").foregroundStyle(.orange).help("May reveal secrets. \(flag.text)")
							default: Image(systemName: "questionmark.circle").foregroundStyle(.secondary).help("Label may be wrong. \(flag.text)")
							}
						}
					}
					.font(.caption)
				}
				if !tool.description.isEmpty {
					Text(tool.description).font(.callout).foregroundStyle(.secondary).lineLimit(1)
				}
			}
			.help(tool.description.isEmpty ? tool.id : "\(tool.id)\n\n\(shortened(tool.description, to: 1_500))")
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
