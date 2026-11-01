import AppKit
import SwiftUI
import UserNotifications

/// The floating panel that asks the user about a waiting tool call, above every app and Space.
/// It never takes keyboard focus on its own, so typing in another app can't answer it by accident;
/// the answer is a click. Closing it doesn't deny anything: the menu bar can bring it back.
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
		let host = NSHostingController(rootView: ApprovalView().environment(Store.shared))
		host.sizingOptions = .preferredContentSize
		panel.contentViewController = host
		return panel
	}
}

/// The oldest waiting request; the next one takes its place when it is answered.
struct ApprovalView: View {
	@Environment(Store.self) private var store

	var body: some View {
		Group {
			if let approval = store.approvals.first {
				ApprovalCard(approval: approval, waiting: store.approvals.count)
					.id(approval.id)
					.transition(.opacity)
			}
		}
		.frame(width: 480)
	}
}

private struct ApprovalCard: View {
	@Environment(Store.self) private var store
	let approval: Approval
	let waiting: Int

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
					Text("\(approval.client) wants to run \(approval.title ?? approval.tool)")
						.font(.headline)
						.lineLimit(3)
						.fixedSize(horizontal: false, vertical: true)
					HStack(spacing: 6) {
						Text(isPlugboard ? "in Plugboard’s settings" : "on \(approval.server)").foregroundStyle(.secondary)
						if approval.destructive {
							Label("Changes data", systemImage: "exclamationmark.triangle.fill")
								.labelStyle(.titleAndIcon)
								.foregroundStyle(.orange)
						}
					}
					.font(.callout)
				}
				Spacer(minLength: 0)
				if waiting > 1 {
					Text("1 of \(waiting)").font(.caption).foregroundStyle(.secondary).monospacedDigit()
				}
			}

			Text(shortened(approval.why, to: 600)).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
				// Cut by length, so Deny and Allow stay on screen; all of it in the tooltip. Not lineLimit: the
				// panel sizes itself to its content, and a line-limited text can answer a different height on
				// each pass, which resizes the window in a loop until AppKit gives up.
				.help(shortened(approval.why, to: 4_000))

			VStack(alignment: .leading, spacing: 6) {
				Text("Arguments").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
				CodeBlock(text: approval.args, language: .json, maxHeight: 180)
			}
			if let script = approval.script {
				Collapsible("From this script", detail: plural(script.split(separator: "\n").count, "line")) {
					CodeBlock(text: script, language: .javascript, maxHeight: 160)
				}
			}

			HStack(spacing: 8) {
				TimelineView(.periodic(from: .now, by: 1)) { context in
					Text("Denied in \(remaining(at: context.date))")
						.font(.caption)
						.foregroundStyle(.secondary)
						.monospacedDigit()
				}
				Spacer()
				Button("Deny") { Task { await store.answer(approval, "deny") } }
					.keyboardShortcut(.cancelAction)
				// Plugboard's own changes are approved one at a time, never for good.
				if approval.permanent != false {
					Button("Always Allow") { Task { await store.answer(approval, "always") } }
						.help("Allow \(approval.toolId) now and from now on. You can change it on the server’s page.")
				}
				// No Return shortcut: allowing takes a deliberate click.
				Button("Allow Once") { Task { await store.answer(approval, "once") } }
					.buttonStyle(.borderedProminent)
			}
			.controlSize(.large)
		}
		.padding(20)
		.padding(.top, 8)
	}

	private func remaining(at now: Date) -> String {
		let left = approval.expires.timeIntervalSince(now)
		// Clamped: a broken expiry time must not crash the conversion.
		let seconds = left.isFinite ? Int(min(max(0, left), 86_400).rounded()) : 0
		return String(format: "%d:%02d", seconds / 60, seconds % 60)
	}
}

/// System notifications for new requests: a click shows the panel, Deny answers from the banner.
/// Allowing always happens in the panel, where the arguments are visible.
@MainActor enum Notifier {
	private static let category = "approval"

	static func setUp() {
		let center = UNUserNotificationCenter.current()
		center.delegate = NotificationDelegate.shared
		let deny = UNNotificationAction(identifier: "deny", title: "Deny", options: [.destructive])
		center.setNotificationCategories([UNNotificationCategory(identifier: category, actions: [deny], intentIdentifiers: [])])
	}

	static func post(_ approvals: [Approval]) {
		Task {
			let center = UNUserNotificationCenter.current()
			guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
			for approval in approvals {
				let content = UNMutableNotificationContent()
				content.title = "\(approval.client) wants to run \(approval.title ?? approval.tool)"
				content.subtitle = approval.server
				content.body = shortened(approval.why, to: 500)
				content.categoryIdentifier = category
				content.userInfo = ["id": approval.id]
				content.sound = .default
				try? await center.add(UNNotificationRequest(identifier: approval.id, content: content, trigger: nil))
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
		let action = response.actionIdentifier
		Task { @MainActor in
			if action == "deny", let id {
				await Store.shared.answer(id: id, "deny")
			} else {
				ApprovalPanel.shared.show()
				NSApp.activate()
			}
		}
		completionHandler()
	}

	/// The panel already shows the request while the app is in front: no banner on top of it.
	nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
		completionHandler([])
	}
}

extension Approval {
	/// A sample request, for snapshots of the panel (PLUGBOARD_DEMO_APPROVAL).
	static let demo = Approval(
		id: "demo0001",
		toolId: "vercel__delete_project",
		server: "vercel",
		tool: "delete_project",
		title: "Delete project",
		client: "claude-code",
		why: "vercel is read-only in Plugboard, and this tool isn’t marked as read-only.",
		reason: "vercel is read-only, and vercel__delete_project is not marked read-only",
		args: "{\n  \"idOrName\": \"workflows-staging\",\n  \"teamId\": \"questom-ai\"\n}",
		script: "const projects = await tools.vercel__list_projects({ teamId: \"questom-ai\" });\nconst stale = projects.filter((p) => p.name.endsWith(\"-staging\"));\nfor (const p of stale) await tools.vercel__delete_project({ idOrName: p.name, teamId: \"questom-ai\" });",
		destructive: true,
		permanent: true,
		createdAt: Date.now.timeIntervalSince1970 * 1000,
		expiresAt: (Date.now.timeIntervalSince1970 + 104) * 1000
	)
}
