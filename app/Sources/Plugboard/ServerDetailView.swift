import SwiftUI

/// One server, every control in one place, laid out like a System Settings pane: what it is, its
/// state, and the way out when something is wrong; who may use it, where it is, each tool with its own
/// switch and approval level, and Remove at the end. Short labels on the page; explanations in tooltips.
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
	@State private var changingURL = Gallery.hooks?.changingURL ?? false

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
		// Again when it connects, signs in, or its tools change, so the list never stays behind the status.
		.task(id: [server?.status, server?.tools.map(String.init)]) {
			// One frame later, so the rest of the page is drawn first.
			try? await Task.sleep(for: .milliseconds(16))
			toolLimit = max(toolLimit, 50)
			await store.loadTools(name)
		}
	}

	private func content(_ server: Server) -> some View {
		Form {
			Section { header(server) }

			Section {
				Toggle("On", isOn: Binding(get: { server.enabled }, set: { on in Task { await store.setEnabled(name, on) } }))
					.help(server.enabled ? "Agents can use this server." : "Agents don’t see this server. Nothing is deleted.")
				Toggle("Read-only", isOn: Binding(get: { server.readOnly }, set: { on in Task { await store.setReadOnly(name, on) } }))
					.help("Tools the server marks read-only run. Anything else asks you first, call by call.")
				LabeledContent("Note for agents") {
					ZStack(alignment: .trailing) {
						// Its own prompt: the field's is as dark as a note would be, or stands on the other side.
						if note.isEmpty {
							Text("Which account it is, or how careful to be").foregroundStyle(.tertiary).lineLimit(1).allowsHitTesting(false).accessibilityHidden(true)
						}
						TextField("Note for agents", text: $note)
							.labelsHidden()
							.multilineTextAlignment(.trailing)
							.onSubmit { Task { await store.setNote(name, note) } }
							.accessibilityHint("Which account it is, or how careful to be")
					}
				}
				.help("Agents read this with the server’s name.")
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
					LabeledContent(server.kind == "stdio" ? "Command" : "URL") {
						HStack(spacing: 10) {
							Text(target).font(.callout.monospaced()).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
								.help(server.era.map { "\(target)\nMCP \($0.protocolVersion)" } ?? target)
							if server.kind == "http" { Button("Change…") { changingURL = true }.help("For a server that moved. Its note, rules, and turned-off tools stay.") }
						}
					}
				}
				LabeledContent("ID for commands") {
					HStack(spacing: 10) {
						Text(server.name).font(.callout.monospaced()).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
						CopyButton(text: server.name, what: "ID")
					}
				}
				.help("What commands and agents call it: plug refresh \(server.name). Its tools’ ids start with \(server.toolPrefix)")
			}

			if let review = store.reviews[name], review.total > 0 { reviewSection(review) }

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
						// Ones with arguments (made with plug events follow, or by an agent) under their type.
						ForEach(subscriptions.filter { $0.name == type.name && !$0.arguments.isEmpty }) { EventSubscriptionRow(subscription: $0, nested: true) }
					}
					ForEach(subscriptions.filter { sub in !eventTypes.contains { $0.name == sub.name } }) { EventSubscriptionRow(subscription: $0) }
				} header: {
					Text("Events")
						.help("Things \(server.displayName) can tell Plugboard about as they happen. Turn one on and Plugboard checks for new ones in the background, keeps them for agents, and shows each as a notification.")
				}
			}

			toolsSection(server)

			Section {
				HStack {
					// A second account makes sense once the first one has worked.
					if server.kind == "http", (server.tools ?? 0) > 0 {
						Button("Add Another Account…") { addingAccount = true }
							.help("Connect a second \(server.displayName) account, workspace, or project as its own server.")
					}
					Spacer()
					Button("Remove \(server.displayName)…", role: .destructive) { confirmingRemove = true }
				}
			}
		}
		.formStyle(.grouped)
		.blurUnderToolbar()
		.modifier(ToolFilter(query: $query, offered: (server.tools ?? 0) > 0 || store.tools[name]?.isEmpty == false))
		.onChange(of: query) { toolLimit = 50 }
		.sheet(isPresented: $addingAccount) { AddAccountSheet(server: server) }
		.sheet(isPresented: $changingURL) { URLSheet(server: server) }
		.modifier(RemoveServerDialog(server: server, asking: $confirmingRemove))
	}

	// MARK: The top card

	/// Icon, name, state, what the state means, and the button that gets it working.
	@ViewBuilder private func header(_ server: Server) -> some View {
		let signingIn = store.signingIn.contains(name)
		HStack(alignment: .center, spacing: 14) {
			ServerIcon(name: server.name, kind: server.kind, size: 56)
			VStack(alignment: .leading, spacing: 4) {
				Text(server.displayName).font(.title2.weight(.semibold)).lineLimit(2)
				HStack(spacing: 6) {
					StatusLabel(text: !server.enabled ? "Off" : signingIn ? "Waiting for your browser" : server.statusText, color: server.enabled ? server.color : .secondary, prominent: server.group == .needsYou && !signingIn)
						.help(server.status == "ready" ? "It connects when an agent uses it." : "")
					// In step with the Tools section below, which has the count when it can't be used.
					if server.group == .ready {
						ForEach([server.toolsText, server.readOnly ? "Read-only" : nil].compactMap { $0 }, id: \.self) { part in
							Text("·").foregroundStyle(.tertiary)
							Text(part).foregroundStyle(.secondary)
						}
					}
				}
				if let meaning = meaning(of: server, signingIn: signingIn) {
					Text(meaning)
						.font(.callout)
						.foregroundStyle(.secondary)
						.textSelection(.enabled)
						.fixedSize(horizontal: false, vertical: true)
				}
			}
			Spacer(minLength: 12)
			ServerFixButton(server: server, large: true)
		}
		.padding(.vertical, 6)
		if server.trouble != nil, let output = Self.output(of: server) {
			VStack(alignment: .leading, spacing: 4) {
				Text(server.kind == "stdio" ? "Its last output" : "Its reply").font(.callout).foregroundStyle(.secondary)
				Text(output).font(.caption.monospaced()).lineLimit(8).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
			}
		}
	}

	/// What the state means for the person, when its name doesn't say it all.
	private func meaning(of server: Server, signingIn: Bool) -> String? {
		if !server.enabled { return "Agents don’t see it. Its settings are kept." }
		if signingIn { return "Finish signing in on the page Plugboard opened." }
		switch server.status {
		case "needs-auth": return "\(server.displayName)’s own page opens in your browser. Agents can use it after that."
		case "auth-expired": return "Agents can’t use \(server.displayName) until you sign in again."
		case "needs-secret": return "It can’t \(server.kind == "stdio" ? "start" : "connect") without \(server.missingText)."
		default: return server.trouble?.detail
		}
	}

	/// A local server's last lines, or a remote one's reply: `reply: … · stderr: a | b` as the daemon keeps them.
	static func output(of server: Server) -> String? {
		guard let detail = server.health?.detail else { return nil }
		let text = detail.replacing(/^(?:reply|stderr):\s/, with: "").replacing(" | ", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
		return text.isEmpty ? nil : shortened(text, to: 1_000)
	}

	// MARK: Safety review

	private func reviewSection(_ review: ServerReview) -> some View {
		Section {
			Text(shortened(review.summary, to: 1_000)).lineLimit(4)
			// The first 10: each has a button, and a big server can have hundreds. Apply All covers the rest.
			ForEach(review.suggestions.prefix(10)) { suggestion in
				LabeledContent {
					Button("Apply") { Task { await store.applySuggestions(name, ids: [suggestion.id]) } }
				} label: {
					Label(shortened(readable(suggestion), to: 600), systemImage: "lightbulb")
						.labelStyle(SuggestionLabelStyle())
				}
			}
			if review.suggestions.count > 1 {
				HStack {
					if review.suggestions.count > 10 { Text("And \((review.suggestions.count - 10).formatted()) more.").foregroundStyle(.secondary) }
					Spacer()
					Button("Apply All \(review.suggestions.count.formatted())") { Task { await store.applySuggestions(name) } }
				}
			}
		} header: {
			Text("Safety review")
				.help("Plugboard reads each tool’s labels and looks for what they miss: tools that run any code, SQL, or command, and tools that may reveal secrets. Suggestions only make things stricter.")
		}
	}

	/// A suggestion with its tool named as the list below names it. Its id is `ask:<tool id>`.
	private func readable(_ suggestion: ServerReview.Suggestion) -> String {
		guard let tool = store.tools[name]?.first(where: { suggestion.id == "ask:\($0.id)" }), tool.title == nil else { return suggestion.text }
		return suggestion.text.replacing("Ask before \(tool.name) runs", with: "Ask before \(Readable.tool(tool.name)) runs")
	}

	// MARK: Tools

	private func toolsSection(_ server: Server) -> some View {
		let tools = store.tools[name] ?? []
		let shown = query.isEmpty ? tools : tools.filter { $0.matches(query) }
		return Section {
			if let error = store.toolsError[name] {
				ToolsFailure(server: server, error: error)
			} else {
				switch ToolsNote(server, listed: store.tools[name]?.count, signingIn: store.signingIn.contains(name)) {
				case let .loading(text):
					HStack(spacing: 8) {
						ProgressView().controlSize(.small)
						Text(text).foregroundStyle(.secondary)
					}
					// Room for the tools on their way, so what is under them doesn't jump.
					ForEach(0..<min(server.tools ?? 0, 6), id: \.self) { _ in ToolPlaceholder() }
				case let .note(text):
					Text(text).foregroundStyle(.secondary)
				case nil: EmptyView()
				}
			}
			if shown.isEmpty, !tools.isEmpty {
				HStack {
					Text("No tools match “\(query)”.").foregroundStyle(.secondary)
					Spacer()
					Button("Clear Filter") { query = "" }
				}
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
					let on = tools.filter(\.on).count
					Text(on == tools.count ? tools.count.formatted() : "\(on.formatted()) of \(tools.count.formatted()) on")
						.foregroundStyle(.secondary)
						.contentTransition(.numericText())
				}
				Spacer()
				if !tools.isEmpty {
					Menu {
						Button("Turn All On") { Task { await store.setTools(allOffPatterns(server), server: name, on: true) } }
							.disabled((server.disabledTools ?? []).isEmpty)
						Button("Turn All Off") { Task { await store.setTools([server.toolPrefix + "*"], server: name, on: false) } }
					} label: {
						Label("Turn every tool on or off", systemImage: "ellipsis.circle").labelStyle(.iconOnly)
					}
					.menuStyle(.borderlessButton)
					.menuIndicator(.hidden)
					.fixedSize()
					.help("Turn every tool on or off")
				}
			}
		}
	}

	/// The patterns that keep tools off, as `plug tools on` takes them.
	private func allOffPatterns(_ server: Server) -> [String] {
		(server.disabledTools ?? []).map { server.toolPrefix + $0 }
	}
}

/// The toolbar's filter, only for a server that has tools to filter.
private struct ToolFilter: ViewModifier {
	@Binding var query: String
	let offered: Bool

	func body(content: Content) -> some View {
		if offered {
			content.searchable(text: $query, placement: .toolbar, prompt: "Filter tools")
		} else {
			content
		}
	}
}

private extension ToolInfo {
	/// By its name as shown, its id, and what it does.
	func matches(_ query: String) -> Bool {
		[name, title ?? Readable.tool(name), description].contains { $0.localizedCaseInsensitiveContains(query) }
	}
}

/// The tools couldn't be read from Plugboard. That says nothing about the server, so it says so; when
/// trying again fails too, the logs are the next place to look.
private struct ToolsFailure: View {
	@Environment(Store.self) private var store
	let server: Server
	let error: String
	@State private var trying = false
	@State private var triedAgain = false

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: 10) {
			Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
			VStack(alignment: .leading, spacing: 2) {
				Text(server.tools.map { $0 > 0 ? "Couldn’t show its \(plural($0, "tool"))" : "Couldn’t show its tools" } ?? "Couldn’t show its tools")
				Text("\(shortened(ServerTrouble.sentence(error), to: 2_000))\(server.group == .ready ? " \(server.displayName) itself still works." : "")")
					.font(.callout)
					.foregroundStyle(.secondary)
					.textSelection(.enabled)
			}
			Spacer(minLength: 8)
			if trying {
				ProgressView().controlSize(.small)
			} else {
				if triedAgain { Button("Open Logs") { NSWorkspace.shared.open(Paths.logs) } }
				Button("Try Again") {
					trying = true
					Task {
						await store.loadTools(server.name)
						trying = false
						triedAgain = true
					}
				}
			}
		}
	}
}

/// Where a tool will be, while the list loads.
private struct ToolPlaceholder: View {
	var body: some View {
		VStack(alignment: .leading, spacing: 2) {
			Text("Tool on its way")
			Text("What the tool does, in a line").font(.callout)
		}
		.redacted(reason: .placeholder)
		.opacity(0.5)
		.accessibilityHidden(true)
	}
}

/// Copies, and says it did.
struct CopyButton: View {
	let text: String
	let what: String
	@State private var copied = false

	var body: some View {
		Button {
			copy(text)
			copied = true
			Task {
				try? await Task.sleep(for: .seconds(1.5))
				copied = false
			}
		} label: {
			Label("Copy \(what)", systemImage: copied ? "checkmark" : "doc.on.doc")
				.labelStyle(.iconOnly)
				.contentTransition(.symbolEffect(.replace))
		}
		.buttonStyle(.borderless)
		.help("Copy \(what)")
	}
}

/// An event type: its switch follows it with no arguments; the menu says what happens with each event.
/// One that Plugboard can't follow from here says why, in place of a switch that can't move.
private struct EventTypeRow: View {
	@Environment(Store.self) private var store
	let type: EventTypeInfo
	let subscription: EventSubscriptionInfo?

	private var needs: [String] { type.requiredArguments }
	private var command: String { "plug events follow \(type.server) \(type.name) \(needs.map { "\($0)=…" }.joined(separator: " "))" }

	var body: some View {
		LabeledContent {
			HStack(spacing: 8) {
				if let subscription, subscription.enabled { EventActions(subscription: subscription) }
				if !type.followable {
					Text("Not available").foregroundStyle(.secondary)
				} else if subscription == nil, !needs.isEmpty {
					Button("Copy Command") { copy(command) }.help("Copy, then fill in \(needs.formatted()): \(command)")
				} else {
					Toggle("Follow \(type.name)", isOn: Binding(get: { subscription?.enabled == true }, set: { on in Task { await store.follow(type, on) } }))
						.labelsHidden()
						.toggleStyle(.switch)
						.help("Follow it")
				}
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				Text(type.name)
				Text(caption)
					.font(.caption)
					.foregroundStyle(subscription?.troubled == true ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
					.lineLimit(3)
			}
		}
	}

	private var caption: String {
		if let state = subscription.flatMap(statusText) { return state }
		let what = type.description.map { ServerTrouble.sentence($0) + " " } ?? ""
		if !type.followable { return what + "It is only sent to an address on the internet, which Plugboard doesn’t have." }
		if !needs.isEmpty { return what + "Following it takes \(needs.formatted())." }
		return what
	}
}

/// A subscription with arguments: what it follows, its state, and its own switch and menu. Under its
/// type (`nested`) only the arguments are said: the name is right above.
private struct EventSubscriptionRow: View {
	@Environment(Store.self) private var store
	let subscription: EventSubscriptionInfo
	var nested = false

	var body: some View {
		LabeledContent {
			HStack(spacing: 8) {
				EventActions(subscription: subscription, canRemove: true)
				Toggle("Follow \(subscription.name), \(subscription.argumentsText)", isOn: Binding(get: { subscription.enabled }, set: { on in Task { await store.change(subscription, enabled: on) } }))
					.labelsHidden()
					.toggleStyle(.switch)
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				Text(nested ? "Only \(subscription.argumentsText)" : subscription.arguments.isEmpty ? subscription.name : "\(subscription.name), \(subscription.argumentsText)")
				Text([statusText(subscription), subscription.createdBy == "user" ? nil : "Set up by \(AgentIcon.name(subscription.createdBy, in: store))."].compactMap { $0 }.joined(separator: " "))
					.font(.caption)
					.foregroundStyle(subscription.troubled ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
					.lineLimit(3)
			}
			.padding(.leading, nested ? 16 : 0)
		}
	}
}

private extension EventSubscriptionInfo {
	var troubled: Bool { enabled && (status == "stopped" || status == "retrying") }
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
	case "stopped": return "Stopped: \(reason(subscription.error, else: "the server ended it"))"
	case "retrying": return "Trying again: \(reason(subscription.error, else: "it failed"))"
	case "starting": return "Starting…"
	default:
		if let last = subscription.lastEventAt { return "Following\(subscription.mode == "push" ? " live" : ""). Last event \(Date(timeIntervalSince1970: last / 1000).formatted(.relative(presentation: .named)))." }
		return "Following\(subscription.mode == "push" ? " live" : ""). No events yet."
	}
}

/// Why, as the end of a sentence. What a server says may be a sentence of its own.
private func reason(_ error: String?, else unknown: String) -> String {
	guard let error, !error.isEmpty else { return unknown + "." }
	return error.localizedCaseInsensitiveContains("timed out") ? "it didn’t answer in time." : ServerTrouble.sentence(error, capital: false)
}

/// A skill: its name and what it's for, and whether Plugboard can check it or won't load it.
private struct SkillRow: View {
	let skill: SkillInfo

	var body: some View {
		LabeledContent {
			if skill.problem != nil {
				Text("Blocked").foregroundStyle(.orange).help("Plugboard keeps it from agents: what the server says about the skill doesn’t add up.")
			} else if !skill.verified {
				Text("Unchecked").foregroundStyle(.secondary).help("\(skill.server) generates this skill, so Plugboard can’t check its files against a list. Agents are told so when they load it.")
			} else if let files = skill.files {
				Text(plural(files, "file")).foregroundStyle(.secondary)
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				Text(skill.name)
				Text(skill.problem.map { "Agents can’t load it: \(ServerTrouble.sentence($0, capital: false))" } ?? skill.description)
					.font(.caption)
					.foregroundStyle(.secondary)
					.lineLimit(3)
			}
		}
		.help(skill.uri)
		.contextMenu {
			Button("Copy URI") { copy(skill.uri) }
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
				Toggle(tool.title ?? Readable.tool(tool.name), isOn: Binding(get: { tool.on }, set: { on in Task { await store.setTools([tool.id], server: server, on: on) } }))
					.labelsHidden()
					.toggleStyle(.switch)
					.controlSize(.small)
					.help(tool.on ? "Turn off: agents won’t see this tool" : tool.offBy.map { "Off by the pattern \($0)" } ?? "Turn on")
			}
		} label: {
			VStack(alignment: .leading, spacing: 2) {
				HStack(spacing: 8) {
					Text(tool.title ?? Readable.tool(tool.name)).lineLimit(1)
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
