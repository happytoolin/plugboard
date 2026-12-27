import AppKit
import SwiftUI
import UserNotifications

/// The floating panel that asks the user about a waiting tool call or a server's question, above every
/// app and Space. It never takes keyboard focus on its own, so typing in another app can't answer it by
/// accident; the answer is a click. A click in a form's text field makes it the key window (the app
/// stays in the background), so the field takes typing. Closing it doesn't deny anything: the menu bar
/// can bring it back.
@MainActor final class ApprovalPanel {
	static let shared = ApprovalPanel()
	private var panel: NSPanel?

	func show() {
		let panel = self.panel ?? make()
		self.panel = panel
		if !panel.isVisible { panel.center() }
		panel.orderFrontRegardless()
	}

	func hide() {
		panel?.orderOut(nil)
	}

	private func make() -> NSPanel {
		let panel = NSPanel(
			contentRect: NSRect(x: 0, y: 0, width: 480, height: 320),
			styleMask: [.titled, .closable, .fullSizeContentView, .nonactivatingPanel],
			backing: .buffered,
			defer: false
		)
		panel.title = "Approval"
		panel.titleVisibility = .hidden
		panel.titlebarAppearsTransparent = true
		panel.isMovableByWindowBackground = true
		panel.isFloatingPanel = true
		panel.level = .floating
		panel.hidesOnDeactivate = false
		panel.isReleasedWhenClosed = false
		panel.becomesKeyOnlyIfNeeded = true
		panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
		let host = NSHostingController(rootView: ApprovalView().environment(Store.shared).galleryActive())
		// Not .preferredContentSize: with a form inside, the panel and its content each kept asking the other
		// for another pass, until AppKit stopped the app. The content says how tall it is, and `fit` follows.
		host.sizingOptions = []
		panel.contentViewController = host
		return panel
	}

	/// As tall as its content, growing downward from where the title bar is.
	fileprivate func fit(_ size: CGSize) {
		// After this layout pass, never during it.
		Task { @MainActor in
			guard let panel, size.height > 1, abs(panel.contentLayoutHeight - size.height) > 0.5 else { return }
			let frame = panel.frameRect(forContentRect: NSRect(origin: .zero, size: size))
			panel.setFrame(NSRect(x: panel.frame.minX, y: panel.frame.maxY - frame.height, width: frame.width, height: frame.height), display: true)
		}
	}
}

private extension NSWindow {
	var contentLayoutHeight: CGFloat { contentView?.frame.height ?? 0 }
}

/// Keep selection tied to the request when another request expires.
struct ApprovalView: View {
	@Environment(Store.self) private var store
	@State private var selected: String?
	@State private var drafts: [String: FormInput] = [:]

	var body: some View {
		let queue = (store.approvals.map { (id: "call-" + $0.id, time: $0.createdAt) }
			+ store.questions.map { (id: "ask-" + $0.id, time: $0.createdAt) })
			.sorted { $0.time < $1.time }.map(\.id)
		let index = queue.firstIndex { $0 == selected } ?? 0
		VStack(spacing: 0) {
			if queue.count > 1 {
				HStack {
					Text("Request \(index + 1) of \(queue.count)").monospacedDigit()
					Spacer()
					Button("Previous", systemImage: "chevron.left") { selected = queue[max(0, index - 1)] }
						.disabled(index == 0)
					Button("Next", systemImage: "chevron.right") { selected = queue[min(index + 1, queue.count - 1)] }
						.disabled(index == queue.count - 1)
				}
				.controlSize(.small).padding(.horizontal, 20).padding(.top, 12)
			}
			if !queue.isEmpty {
				let key = queue[index]
				if let question = store.questions.first(where: { "ask-" + $0.id == key }) {
					QuestionCard(question: question, input: Binding {
						drafts[key] ?? FormInput(question.fields)
					} set: { drafts[key] = $0 }).id(key)
				} else if let approval = store.approvals.first(where: { "call-" + $0.id == key }) {
					ApprovalCard(approval: approval).id(key)
				}
			}
		}
		.onChange(of: queue) { _, ids in
			drafts = drafts.filter { ids.contains($0.key) }
			if !ids.contains(selected ?? "") { selected = ids.first }
		}
		.frame(width: 480)
		.fixedSize(horizontal: false, vertical: true)
		.onGeometryChange(for: CGSize.self) { $0.size } action: { ApprovalPanel.shared.fit($0) }
		.frame(maxHeight: .infinity, alignment: .top)
	}
}

/// A second click on a disappearing button must not answer the next request.
private struct DeliberateAnswer: ViewModifier {
	@State private var ready = false

	func body(content: Content) -> some View {
		content.disabled(!ready).task {
			do {
				try await Task.sleep(for: .seconds(NSEvent.doubleClickInterval))
				ready = true
			} catch { return }
		}
	}
}

private struct ApprovalCard: View {
	@Environment(Store.self) private var store
	let approval: Approval
	@State private var grant = Gallery.hooks?.approvalGrant
	// Both come from outside: cut, so a name of thousands of letters can't push Deny off the screen.
	private var client: String { shortened(AgentIcon.name(approval.client, in: store), to: 40) }
	/// The title the server gives the tool, unless it says something else than the name rules go by.
	private var tool: String { ownTitle == nil ? shortened(approval.title ?? Readable.tool(approval.tool), to: 140) : shortened(Readable.tool(approval.tool), to: 140) }
	/// Then the title is only what the server says of itself: "Totally safe" on a tool that deletes.
	private var ownTitle: String? {
		guard let title = approval.title, Readable.tool(approval.tool).lowercased() != title.lowercased() else { return nil }
		return title
	}

	private var reason: String {
		guard approval.why.hasPrefix(approval.server + " ") else { return approval.why }
		return store.title(of: approval.server) + approval.why.dropFirst(approval.server.count)
	}

	private var kind: String { store.servers.first { $0.name == approval.server }?.kind ?? "http" }
	/// Plugboard's own tools: a change to Plugboard itself, not a call to a server.
	private var isPlugboard: Bool { approval.server == "plugboard" }

	var body: some View {
		VStack(alignment: .leading, spacing: 14) {
			HStack(alignment: .top, spacing: 12) {
				if isPlugboard {
					Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 40, height: 40)
				} else {
					ServerIcon(name: approval.server, kind: kind, size: 40)
				}
				VStack(alignment: .leading, spacing: 3) {
					Text("\(client) wants to run “\(tool)”")
						.font(.headline)
						.help(shortened(approval.toolId, to: 400))
						.fixedSize(horizontal: false, vertical: true)
					HStack(spacing: 6) {
						Text(isPlugboard ? "in Plugboard’s settings" : "on \(store.title(of: approval.server))").foregroundStyle(.secondary)
						if approval.destructive {
							Label("Changes data", systemImage: "exclamationmark.triangle.fill")
								.labelStyle(.titleAndIcon)
								.foregroundStyle(.orange)
						}
					}
					.font(.callout)
					if let ownTitle {
						Text("\(store.title(of: approval.server)) calls it “\(shortened(ownTitle, to: 60))”").font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
					}
				}
				Spacer(minLength: 0)
			}

			Text(shortened(reason, to: 300)).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
				// Cut by length, so Deny and Allow stay on screen; all of it in the tooltip. Not lineLimit: the
				// panel sizes itself to its content, and a line-limited text can answer a different height on
				// each pass, which resizes the window in a loop until AppKit gives up.
				.help(shortened(approval.why, to: 4_000))

			VStack(alignment: .leading, spacing: 6) {
				HStack {
					Text("Arguments").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
					if let target = Readable.callTarget(approval.args) {
						Text(target).font(.callout.weight(.medium)).fixedSize(horizontal: false, vertical: true)
					}
				}
				CodeBlock(text: approval.args, language: .json, maxHeight: 180)
			}
			if let script = approval.script {
				Collapsible("From this script", detail: plural(script.split(separator: "\n").count, "line")) {
					CodeBlock(text: script, language: .javascript, maxHeight: 160)
				}
			}

			Divider()
			if let grant {
				Text(grant == "session"
					? "Allow this call and let \(client) use “\(tool)” on \(store.title(of: approval.server)) with any arguments for the next 8 hours. You can stop it in Settings, under Approvals."
					: "Allow this call and let all agents use “\(tool)” on \(store.title(of: approval.server)) with any arguments from now on. You can change it on the server’s page.")
					.font(.callout).fixedSize(horizontal: false, vertical: true)
			}
			HStack(spacing: 8) {
				TimelineView(.periodic(from: .now, by: 1)) { context in
					Text("Denies itself in \(countdown(to: approval.expires, at: context.date))")
						.font(.caption).foregroundStyle(.secondary).monospacedDigit()
				}
				Spacer()
				if let grant {
					Button("Back") { self.grant = nil }
					Button("Deny") { Task { await store.answer(approval, "deny") } }
						.keyboardShortcut(.cancelAction)
					Button(grant == "session" ? "Allow for 8 Hours" : "Always Allow for All Agents") {
						Task { await store.answer(approval, grant) }
					}
				} else {
					if approval.permanent != false && !isPlugboard {
						Menu("Future Calls") {
							Button("Allow for 8 Hours…") { grant = "session" }
							Button("Always Allow for All Agents…") { grant = "always" }
						}
						.fixedSize().controlSize(.regular)
					}
					Button("Deny") { Task { await store.answer(approval, "deny") } }
						.keyboardShortcut(.cancelAction).buttonStyle(.borderedProminent)
					// No Return shortcut: allowing takes a deliberate click.
					Button("Allow Once") { Task { await store.answer(approval, "once") } }
				}
			}
			.controlSize(.large)
			.modifier(DeliberateAnswer())
		}
		.padding(20)
		.padding(.top, -4)
	}
}

/// A server's question in the middle of a call: a form to fill in, or a page to open.
private struct QuestionCard: View {
	@Environment(Store.self) private var store
	let question: Question
	@Binding var input: FormInput
	@FocusState private var focus: String?

	private var kind: String { store.servers.first { $0.name == question.server }?.kind ?? "http" }
	private var content: [String: FormValue]? { input.content(question.fields) }
	private var host: String { shortened(question.host ?? "the page", to: 60) }

	var body: some View {
		VStack(alignment: .leading, spacing: 14) {
			HStack(alignment: .top, spacing: 12) {
				ServerIcon(name: question.server, kind: kind, size: 40)
				VStack(alignment: .leading, spacing: 3) {
					Text(question.mode == .url ? "\(store.title(of: question.server)) asks you to open a page" : "\(store.title(of: question.server)) asks for some details")
						.font(.headline)
						.lineLimit(3)
						.fixedSize(horizontal: false, vertical: true)
					if let client = question.client {
						let name = shortened(AgentIcon.name(client, in: store), to: 60)
						Text(question.toolName.map { "\(name) · \(shortened(Readable.tool($0), to: 140))" } ?? name)
							.font(.callout)
							.foregroundStyle(.secondary)
					}
				}
				Spacer(minLength: 0)
			}

			if !question.message.isEmpty {
				// Cut by length, not lineLimit, for the same reason as a request's reason.
				Text(shortened(question.message, to: 600)).font(.callout).fixedSize(horizontal: false, vertical: true)
					.help(shortened(question.message, to: 4_000))
			}

			switch question.mode {
			case .form: form
			case .url: link
			}

			HStack(spacing: 8) {
				TimelineView(.periodic(from: .now, by: 1)) { context in
					Text("Closes in \(countdown(to: question.expires, at: context.date))")
						.font(.caption)
						.foregroundStyle(.secondary)
						.monospacedDigit()
				}
				Spacer()
				switch question.mode {
				case .form:
					// One way out: closing without an answer and declining both leave the server without one.
					Button("Decline") { answer("decline") }
						.keyboardShortcut(.cancelAction)
						.help("The server gets no answer, and the agent is told you declined")
					// No Return shortcut, as for a request: sending takes a deliberate click.
					Button("Send") { answer("accept", content: content) }
						.buttonStyle(.borderedProminent)
						.disabled(content == nil)
				case .url:
					Button("Decline") { answer("decline") }
						.keyboardShortcut(.cancelAction)
					Button(host.count > 22 ? "Open in Browser" : "Open \(host)") { Task { await store.openLink(of: question) } }
						.buttonStyle(.borderedProminent)
						.disabled(question.link == nil)
						.help("Open the page in your browser")
				}
			}
			.controlSize(.large)
			.modifier(DeliberateAnswer())
		}
		.padding(20)
		.padding(.top, -4)
	}

	@ViewBuilder private var form: some View {
		VStack(alignment: .leading, spacing: 10) {
			let rows = VStack(alignment: .leading, spacing: 12) {
				ForEach(question.fields) { field in
					FieldRow(field: field, input: $input, focus: $focus)
				}
			}
			// A long form scrolls in a fixed height, so the panel stays on screen.
			if question.fields.count > 6 {
				ScrollView { rows.padding(.trailing, 14).frame(maxWidth: .infinity, alignment: .leading) }.frame(height: 340)
			} else {
				rows
			}
			if let field = question.fields.first(where: { input.problem($0) == "Required" }) {
				Text("“\(field.title)” is required to send.").font(.callout.weight(.medium))
			}
			// MCP forbids asking for secrets in a form; a server that does is misbehaving.
			Label("Don’t type passwords or keys here.", systemImage: "lock.slash")
				.font(.caption)
				.foregroundStyle(.secondary)
		}
	}

	/// The page's host large, so a lookalike stands out, and the whole link small.
	private var link: some View {
		VStack(alignment: .leading, spacing: 4) {
			Label {
				Text(shortened(question.host ?? "", to: 200)).font(.body.weight(.semibold))
			} icon: {
				Image(systemName: question.link == nil ? "exclamationmark.triangle.fill" : "globe")
					.foregroundStyle(question.link == nil ? .orange : .secondary)
			}
			Text(shortened(question.url ?? "", to: 2_000))
				.font(.caption)
				.foregroundStyle(.secondary)
				.lineLimit(1)
				.truncationMode(.middle)
				.help(shortened(question.url ?? "", to: 4_000))
			if question.link == nil {
				Text("This isn’t a web page, so Plugboard won’t open it.").font(.caption).foregroundStyle(.orange)
			}
		}
		.padding(10)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 8))
	}

	private func answer(_ action: String, content: [String: FormValue]? = nil) {
		Task { await store.answer(question, action, content: content) }
	}
}

/// One field of a question's form: its name, its control, its help, and what is wrong with it.
private struct FieldRow: View {
	let field: Question.Field
	@Binding var input: FormInput
	var focus: FocusState<String?>.Binding

	var body: some View {
		VStack(alignment: .leading, spacing: 4) {
			if case .toggle = field.kind {
				Toggle(field.title, isOn: flag).toggleStyle(.switch).controlSize(.small)
			} else {
				HStack(spacing: 6) {
					Text(field.title).font(.callout.weight(.medium))
					if field.required { Text("Required").font(.caption).foregroundStyle(.secondary) }
				}
				control
			}
			if let help = field.help {
				Text(shortened(help, to: 300)).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
			}
			if let problem = shownProblem {
				Text(problem).font(.caption).foregroundStyle(.red).transition(.opacity)
			}
		}
		.animation(Motion.quick, value: shownProblem)
	}

	@ViewBuilder private var control: some View {
		switch field.kind {
		case let .text(format):
			TextField(Self.placeholder(format), text: text)
				.textFieldStyle(.roundedBorder)
				.focused(focus, equals: field.name)
		case let .number(integer):
			TextField(numberPlaceholder(integer), text: text)
				.textFieldStyle(.roundedBorder)
				.monospacedDigit()
				.frame(maxWidth: 180)
				.focused(focus, equals: field.name)
		case let .choice(options):
			Picker(field.title, selection: text) {
				Text("Choose…").tag("")
				ForEach(options, id: \.value) { Text($0.title).tag($0.value) }
			}
			.labelsHidden()
			.fixedSize()
		case let .choices(options):
			VStack(alignment: .leading, spacing: 4) {
				ForEach(options, id: \.value) { option in
					Toggle(option.title, isOn: pick(option.value)).toggleStyle(.checkbox)
				}
			}
		case .toggle:
			EmptyView()
		}
	}

	/// What is wrong, once the user has typed something and moved on: an empty required field only
	/// keeps Send off.
	private var shownProblem: String? {
		guard focus.wrappedValue != field.name, let problem = input.problem(field) else { return nil }
		switch field.kind {
		case .text, .number: return (input.text[field.name] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : problem
		default: return nil
		}
	}

	private var text: Binding<String> {
		Binding { input.text[field.name] ?? "" } set: { input.text[field.name] = $0 }
	}

	private var flag: Binding<Bool> {
		Binding { input.flags[field.name] ?? false } set: { input.flags[field.name] = $0 }
	}

	private func pick(_ value: String) -> Binding<Bool> {
		Binding {
			input.picks[field.name]?.contains(value) ?? false
		} set: { on in
			if on { input.picks[field.name, default: []].insert(value) } else { input.picks[field.name]?.remove(value) }
		}
	}

	private static func placeholder(_ format: String?) -> String {
		switch format {
		case "email": "name@example.com"
		case "uri": "https://"
		case "date": "YYYY-MM-DD"
		case "date-time": "YYYY-MM-DDThh:mm"
		default: ""
		}
	}

	private func numberPlaceholder(_ integer: Bool) -> String {
		switch (field.minimum, field.maximum) {
		case let (minimum?, maximum?): "\(FormInput.format(minimum)) to \(FormInput.format(maximum))"
		case let (minimum?, nil): "At least \(FormInput.format(minimum))"
		case let (nil, maximum?): "At most \(FormInput.format(maximum))"
		case (nil, nil): integer ? "Whole number" : "Number"
		}
	}
}

/// The time left as m:ss.
private func countdown(to expires: Date, at now: Date) -> String {
	let left = expires.timeIntervalSince(now)
	// Clamped: a broken expiry time must not crash the conversion.
	let seconds = left.isFinite ? Int(min(max(0, left), 86_400).rounded()) : 0
	return String(format: "%d:%02d", seconds / 60, seconds % 60)
}

/// System notifications for new requests: a click shows the panel, Deny answers from the banner.
/// Allowing always happens in the panel, where the arguments are visible.
@MainActor enum Notifier {
	private static let category = "approval"
	private static let learnedCategory = "learned"

	static func setUp() {
		let center = UNUserNotificationCenter.current()
		center.delegate = NotificationDelegate.shared
		let deny = UNNotificationAction(identifier: "deny", title: "Deny", options: [.destructive])
		let undo = UNNotificationAction(identifier: "undo", title: "Undo", options: [])
		center.setNotificationCategories([
			UNNotificationCategory(identifier: category, actions: [deny], intentIdentifiers: []),
			UNNotificationCategory(identifier: learnedCategory, actions: [undo], intentIdentifiers: []),
		])
	}

	static func post(_ approvals: [Approval]) {
		Task {
			let center = UNUserNotificationCenter.current()
			guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
			for approval in approvals {
				let content = UNMutableNotificationContent()
				content.title = "\(approval.client) wants to run \(approval.title ?? approval.tool)"
				content.subtitle = Store.shared.title(of: approval.server)
				content.body = shortened(approval.why, to: 500)
				content.categoryIdentifier = category
				content.userInfo = ["id": approval.id]
				content.sound = .default
				try? await center.add(UNNotificationRequest(identifier: approval.id, content: content, trigger: nil))
			}
		}
	}

	/// A server's question. A click shows the panel; it is answered there, never from the banner.
	static func post(questions: [Question]) {
		Task {
			let center = UNUserNotificationCenter.current()
			guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
			for question in questions {
				let content = UNMutableNotificationContent()
				content.title = question.mode == .url ? "\(Store.shared.title(of: question.server)) asks you to open \(question.host ?? "a page")" : "\(Store.shared.title(of: question.server)) asks for some details"
				if let client = question.client { content.subtitle = "While \(client) works" }
				content.body = shortened(question.message, to: 500)
				content.userInfo = ["id": question.id]
				content.sound = .default
				try? await center.add(UNNotificationRequest(identifier: question.id, content: content, trigger: nil))
			}
		}
	}

	/// The notification for a learned tool. Its own space, apart from approval ids.
	static func learnedId(_ toolId: String) -> String { "learned:\(toolId)" }

	/// Plugboard now allows a tool the user kept approving. Undo makes it ask again; a click shows the list.
	static func post(learned rules: [LearnedRule]) {
		Task {
			let center = UNUserNotificationCenter.current()
			guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
			for rule in rules {
				let content = UNMutableNotificationContent()
				content.title = "Plugboard now allows \(rule.toolId)"
				content.subtitle = Store.shared.title(of: rule.server)
				content.body = "You approved it again and again, so it runs without asking. Undo to be asked again."
				content.categoryIdentifier = learnedCategory
				content.userInfo = ["learned": rule.toolId]
				try? await center.add(UNNotificationRequest(identifier: learnedId(rule.toolId), content: content, trigger: nil))
			}
		}
	}

	/// Events from subscriptions that notify. A click opens the server's page; nothing is answered.
	static func post(events: [InboxEventInfo]) {
		Task {
			let center = UNUserNotificationCenter.current()
			guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
			// A burst (a backlog after sleep) is one notification, not dozens.
			let shown = events.count > 3 ? Array(events.suffix(1)) : events
			for event in shown {
				let content = UNMutableNotificationContent()
				content.title = events.count > 3 ? "\(events.count) events from your servers" : "\(event.server): \(event.name)"
				content.body = shortened(event.summary, to: 300)
				content.userInfo = ["server": event.server]
				try? await center.add(UNNotificationRequest(identifier: "event:\(event.seq)", content: content, trigger: nil))
			}
		}
	}

	static func remove(_ ids: [String]) {
		UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids)
	}
}

private final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate, Sendable {
	static let shared = NotificationDelegate()

	nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
		let id = response.notification.request.content.userInfo["id"] as? String
		let learned = response.notification.request.content.userInfo["learned"] as? String
		let server = response.notification.request.content.userInfo["server"] as? String
		let action = response.actionIdentifier
		Task { @MainActor in
			if let server {
				NSWorkspace.shared.open(Route.servers(server).url)
			} else if let learned {
				if action == "undo" {
					await Store.shared.settleLearned(toolId: learned, "undo")
				} else {
					NSWorkspace.shared.open(Page.approvals.route.url)
				}
			} else if action == "deny", let id {
				await Store.shared.answer(id: id, "deny")
			} else {
				ApprovalPanel.shared.show()
				NSApp.activate()
			}
		}
		completionHandler()
	}

	/// The panel already shows the request while the app is in front: no banner on top of it. A
	/// learned tool is shown nowhere else at that moment, so its banner (with Undo) still shows.
	nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
		let info = notification.request.content.userInfo
		completionHandler(info["learned"] != nil || info["server"] != nil ? [.banner, .list] : [])
	}
}

extension Approval {
	/// A sample request, for snapshots of the panel (PLUGBOARD_DEMO_APPROVAL).
	static let demo = Approval(
		id: "demo0001",
		toolId: "github__merge_pull_request",
		server: "github",
		tool: "merge_pull_request",
		title: "Merge pull request",
		client: "claude-code",
		why: "github marks this tool as able to change or delete data.",
		reason: "github__merge_pull_request is marked destructive",
		args: "{\n  \"owner\": \"acme\",\n  \"repo\": \"storefront\",\n  \"pullNumber\": 489,\n  \"merge_method\": \"squash\"\n}",
		script: "const pr = await tools.github.get_pull_request({ owner: \"acme\", repo: \"storefront\", pullNumber: 489 });\nif (pr.mergeable_state === \"clean\") {\n  await tools.github.merge_pull_request({ owner: \"acme\", repo: \"storefront\", pullNumber: 489, merge_method: \"squash\" });\n}",
		destructive: true,
		permanent: true,
		askedIn: nil,
		createdAt: Date.now.timeIntervalSince1970 * 1000,
		expiresAt: (Date.now.timeIntervalSince1970 + 104) * 1000
	)
}

extension Question {
	/// A sample form and a sample link, for snapshots of the panel (PLUGBOARD_DEMO_QUESTION).
	static var demos: [Question] {
		let now = Date.now.timeIntervalSince1970 * 1000
		let json = """
		[
		  {"id": "demoq001", "server": "linear", "client": "claude-code", "toolId": "linear__create_issue", "mode": "form",
		   "message": "Which team should the new issue go to, and how urgent is it?",
		   "schema": {"type": "object", "properties": {
		     "team": {"type": "string", "title": "Team", "oneOf": [{"const": "eng", "title": "Engineering"}, {"const": "design", "title": "Design"}]},
		     "priority": {"type": "integer", "title": "Priority", "description": "1 is the most urgent.", "minimum": 1, "maximum": 4, "default": 3},
		     "labels": {"type": "array", "title": "Labels", "items": {"enum": ["bug", "regression", "customer"]}},
		     "notify": {"type": "boolean", "title": "Tell the team in Slack", "default": true},
		     "email": {"type": "string", "title": "Reporter’s email", "format": "email"}
		   }, "required": ["team", "priority"]},
		   "createdAt": \(now), "expiresAt": \(now + 290_000)},
		  {"id": "demoq002", "server": "stripe", "client": "codex", "toolId": "stripe__create_payment_link", "mode": "url",
		   "message": "Confirm the payment method for this account.",
		   "url": "https://connect.stripe.com/setup/s/acct_1Nv0FGQ9RKHgCVdK/RvVq3s2Lx4Hn", "host": "connect.stripe.com",
		   "createdAt": \(now + 1), "expiresAt": \(now + 290_000)}
		]
		"""
		return (try? decodeJSON(Lossy<Question>.self, from: Data(json.utf8)))?.items ?? []
	}
}
