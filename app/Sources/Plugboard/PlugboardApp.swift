import ServiceManagement
import SwiftUI

/// Settings keys, shared by the scenes and the app delegate.
enum Pref {
	static let showInDock = "showInDock"
	static let showInMenuBar = "showInMenuBar"
}

@main
struct PlugboardApp: App {
	@NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
	@AppStorage(Pref.showInMenuBar) private var showInMenuBar = true
	private let store = Store.shared

	var body: some Scene {
		Window("Plugboard", id: "main") {
			MainWindow()
				.environment(store)
				.galleryActive()
				.frame(minWidth: 760, minHeight: 480)
				// plugboard:// links: sign-in results, notifications, other apps (see Route).
				.onOpenURL { url in
					store.open(url)
					NSApp.activate()
				}
		}
		.defaultSize(width: 960, height: 640)
		.handlesExternalEvents(matching: ["plugboard"])
		// Menu bar only: start quietly, without the window.
		.defaultLaunchBehavior(UserDefaults.standard.object(forKey: Pref.showInDock) as? Bool ?? true ? .presented : .suppressed)

		MenuBarExtra(isInserted: $showInMenuBar) {
			MenuBarMenu().environment(store)
		} label: {
			// A raised hand while a call or a question waits for the user's answer; an empty panel while it's down.
			if store.waitingCount > 0 {
				Image(systemName: "hand.raised.fill")
			} else {
				Image(nsImage: store.daemon == .offline ? Mark.unplugged : Mark.plugged)
			}
		}

		.commands { PlugboardCommands(store: store) }

		Settings {
			SettingsView().environment(store)
		}
	}
}

/// The menu bar commands of a Mac app: New and Import in File, the pages and Refresh in View.
struct PlugboardCommands: Commands {
	let store: Store

	var body: some Commands {
		CommandGroup(replacing: .newItem) {
			Button("Add Server…") { store.sheet = .addServer }
				.keyboardShortcut("n")
			Button("Import Servers…") { store.sheet = .importServers }
				.keyboardShortcut("i", modifiers: [.command, .shift])
		}
		CommandGroup(before: .sidebar) {
			Button("Back") { store.goBack() }
				.keyboardShortcut("[")
				.disabled(!store.canGoBack)
			Button("Forward") { store.goForward() }
				.keyboardShortcut("]")
				.disabled(!store.canGoForward)
			Divider()
			ForEach(Array(Page.allCases.filter { !$0.isSetting }.enumerated()), id: \.element) { index, page in
				Button(page.rawValue) { store.navigate(to: page.route) }
					.keyboardShortcut(KeyEquivalent(Character("\(index + 1)")))
			}
			Divider()
			Button("Refresh") { Task { await store.refresh() } }
				.keyboardShortcut("r")
				.disabled(store.daemon == .offline)
			Divider()
		}
	}
}

extension Page {
	/// This page as a place to go.
	var route: Route {
		switch self {
		case .overview: .overview
		case .servers: .servers(nil)
		case .activity: .activity(nil)
		case .agents: .agents
		case .discover: .discover(nil)
		case .general, .approvals, .access: .settings(settingsSlug)
		}
	}
}

final class AppDelegate: NSObject, NSApplicationDelegate {
	@MainActor func applicationDidFinishLaunching(_ notification: Notification) {
		// Info.plist starts the app as a menu bar app (LSUIElement), so hiding the Dock icon never flashes it.
		if !Gallery.requested, UserDefaults.standard.object(forKey: Pref.showInDock) as? Bool ?? true { NSApp.setActivationPolicy(.regular) }
		Store.shared.start()
		Snapshot.runIfRequested()
		Gallery.runIfRequested()
	}

	/// A menu bar app keeps running when its window closes.
	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

/// The menu under the menu bar icon: a plain native menu, with each server's icon.
struct MenuBarMenu: View {
	@Environment(Store.self) private var store
	@Environment(\.openWindow) private var openWindow
	@Environment(\.openSettings) private var openSettings

	var body: some View {
		if store.waitingCount > 0 {
			Button("Review \(plural(store.waitingCount, "Request"))…") {
				ApprovalPanel.shared.show()
				NSApp.activate()
			}
		}
		ForEach(Array(Set(store.waitingInAgents)).sorted(), id: \.self) { agent in
			let count = store.waitingInAgents.filter { $0 == agent }.count
			Text("\(plural(count, "request")) waiting for your answer in \(agent)")
		}
		if store.waitingCount > 0 || !store.waitingInAgents.isEmpty {
			Divider()
		}
		switch store.daemon {
		case .online:
			Text("\(store.readyServers.count) of \(plural(store.enabledServers.count, "server")) ready · \(plural(store.connectedAgents.count, "agent"))")
		case .offline:
			Text("Plugboard isn't running")
			Button("Start Plugboard") { Task { await store.startDaemon() } }
		case .checking:
			Text("Checking…")
		}
		Divider()
		ForEach(store.enabledServers) { server in
			if server.canSignIn {
				Button { Task { await store.signIn(server.name) } } label: {
					Label { Text("\(server.displayName) — Sign In…") } icon: { Image(nsImage: menuIcon(server)) }
				}
			} else {
				Button { show(.servers, highlight: server.name) } label: {
					Label { Text("\(server.displayName) — \(server.tools.map { plural($0, "tool") } ?? server.statusText)") } icon: { Image(nsImage: menuIcon(server)) }
				}
			}
		}
		if !store.enabledServers.isEmpty { Divider() }
		Button("Open Plugboard") { show(.servers) }.keyboardShortcut("o")
		Button("Activity") { show(.activity) }
		Button("Refresh Tools") { Task { await store.refresh() } }
			.keyboardShortcut("r")
			.disabled(store.daemon == .offline)
		Divider()
		Button("Settings…") {
			NSApp.activate()
			openSettings()
		}
		.keyboardShortcut(",")
		Button("Quit Plugboard") { NSApp.terminate(nil) }.keyboardShortcut("q")
	}

	private func show(_ section: Page, highlight: String? = nil) {
		store.navigate(to: section == .servers ? .servers(highlight) : section.route)
		openWindow(id: "main")
		NSApp.activate()
	}

	/// The server's icon at menu size, with a status dot in its corner when it needs the user.
	private func menuIcon(_ server: Server) -> NSImage {
		let size = NSSize(width: 16, height: 16)
		let icon = store.icons[server.name]
		let look = icon.map { IconLook.of($0) }
		let image = NSImage(size: size, flipped: false) { rect in
			if let icon, let look {
				// As in LogoTile: edge to edge when the logo has its own background; a plain mark the
				// menu's shade would hide is drawn in the opposite one.
				NSGraphicsContext.saveGraphicsState()
				NSBezierPath(roundedRect: rect, xRadius: 3.5, yRadius: 3.5).addClip()
				if look.fullBleed {
					icon.draw(in: rect)
				} else {
					let dark = NSAppearance.currentDrawing().bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
					let flip = (look.tone == .dark && dark) || (look.tone == .light && !dark)
					(flip ? icon.filled(with: dark ? .white : .black) : icon).draw(in: rect.insetBy(dx: 1, dy: 1))
				}
				NSGraphicsContext.restoreGraphicsState()
			} else {
				server.statusColor.setFill()
				NSBezierPath(ovalIn: rect.insetBy(dx: 4, dy: 4)).fill()
			}
			if store.icons[server.name] != nil, server.needsUser {
				NSColor.systemOrange.setFill()
				NSBezierPath(ovalIn: NSRect(x: rect.maxX - 6, y: rect.minY, width: 6, height: 6)).fill()
			}
			return true
		}
		image.isTemplate = false
		return image
	}
}

/// Plugboard's settings in one window (⌘,): the same parts the main window's sidebar shows as pages,
/// laid out as every page is.
struct SettingsView: View {
	var body: some View {
		RowsPage {
			GeneralSettings()
			ApprovalSettings()
			AgentAccessSettings()
		}
		.frame(width: 540, height: 640)
	}
}

/// A settings page in the main window, laid out as Servers and Activity are: rows on a flat page.
struct SettingsPage<Content: View>: View {
	let page: Page
	@ViewBuilder let content: Content

	var body: some View {
		RowsPage { content }
			.navigationTitle(page.rawValue)
	}
}

/// One setting: what it is, a line on what it does, and its control on the right.
struct SettingRow<Control: View>: View {
	let title: String
	var detail: String?
	@ViewBuilder let control: Control

	var body: some View {
		HStack(alignment: .center, spacing: 16) {
			VStack(alignment: .leading, spacing: 2) {
				Text(title)
				if let detail {
					Text(detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
				}
			}
			Spacer(minLength: 12)
			control
		}
		.pageRow()
	}
}

/// One of several choices, as a row: its name, what it means, and a checkmark on the one in effect.
struct ChoiceRow: View {
	let title: String
	let detail: String
	let chosen: Bool
	var disabled = false
	let choose: () -> Void

	var body: some View {
		Button(action: choose) {
			HStack(alignment: .center, spacing: 16) {
				VStack(alignment: .leading, spacing: 2) {
					Text(title)
					Text(detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
				}
				Spacer(minLength: 12)
				Image(systemName: "checkmark")
					.font(.body.weight(.semibold))
					.foregroundStyle(.tint)
					.opacity(chosen ? 1 : 0)
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.disabled(disabled)
		.pageRow()
		.accessibilityAddTraits(chosen ? .isSelected : [])
	}
}

/// The app itself and the daemon: Dock, menu bar, login, and where its files are.
struct GeneralSettings: View {
	@Environment(Store.self) private var store
	@AppStorage(Pref.showInDock) private var showInDock = true
	@AppStorage(Pref.showInMenuBar) private var showInMenuBar = true
	@State private var openAtLogin = SMAppService.mainApp.status == .enabled

	var body: some View {
		RowsSection(title: "App") {
			// One of the two always stays on, or the app could not be reached.
			SettingRow(title: "Show in Dock") {
				Toggle("Show in Dock", isOn: $showInDock).labelsHidden().toggleStyle(.switch).disabled(showInDock && !showInMenuBar)
			}
			SettingRow(title: "Show in menu bar", detail: "The plug icon, with each server’s state.") {
				Toggle("Show in menu bar", isOn: $showInMenuBar).labelsHidden().toggleStyle(.switch).disabled(showInMenuBar && !showInDock)
			}
			SettingRow(title: "Open at login") {
				Toggle("Open at login", isOn: $openAtLogin).labelsHidden().toggleStyle(.switch)
			}
		}
		.onChange(of: showInDock) { _, show in
			NSApp.setActivationPolicy(show ? .regular : .accessory)
			NSApp.activate()
		}
		.onChange(of: openAtLogin) { _, on in
			do {
				if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
			} catch {
				store.report(on ? "Couldn’t open Plugboard at login" : "Couldn’t stop opening Plugboard at login", describe(error))
				openAtLogin = SMAppService.mainApp.status == .enabled
			}
		}
		RowsSection(title: "Daemon") {
			SettingRow(title: "Status") {
				switch store.daemon {
				case let .online(version): Text("Running, version \(version)").foregroundStyle(.secondary)
				case .offline: Text("Not running").foregroundStyle(.secondary)
				case .checking: Text("Checking…").foregroundStyle(.secondary)
				}
			}
			if let endpoint = store.endpoint {
				SettingRow(title: "Agents connect to") {
					Text(endpoint.absoluteString).foregroundStyle(.secondary).textSelection(.enabled)
				}
			}
			SettingRow(title: "Files", detail: "The config, and the daemon’s logs.") {
				HStack {
					Button("Open Config") { NSWorkspace.shared.open(Paths.config) }
					Button("Open Logs") { NSWorkspace.shared.open(Paths.logs) }
				}
			}
		}
	}
}

/// What happens to calls of tools no rule names.
struct ApprovalSettings: View {
	@Environment(Store.self) private var store

	private let choices: [(level: String, title: String, detail: String)] = [
		("auto", "Follow the tool’s hints", "Tools that only read run; ones that change data ask you first."),
		("allow", "Allow", "Every tool without a rule runs."),
		("ask", "Ask first", "Every call waits for you in a panel, and is denied after 2 minutes."),
		("deny", "Block", "Only tools with a rule of their own can run."),
	]

	var body: some View {
		RowsSection(title: "Tools without a rule", help: "Set single tools on each server’s page; those rules come first.") {
			ForEach(choices, id: \.level) { choice in
				ChoiceRow(title: choice.title, detail: choice.detail, chosen: store.policyDefault == choice.level) {
					Task { await store.setDefaultPolicy(choice.level) }
				}
			}
		}
		if !store.learned.isEmpty {
			RowsSection(title: "Learned from your answers", help: "You approved these tools again and again, so Plugboard allows them without asking. Undo makes one ask again.") {
				ForEach(store.learned) { rule in
					StandingRow(title: rule.toolId, detail: "Allowed \(rule.date.formatted(.relative(presentation: .named))), after \(rule.client)’s calls") {
						Button("Keep") { Task { await store.settle(rule, "keep") } }
						Button("Undo") { Task { await store.settle(rule, "undo") } }
					}
				}
			}
		}
		let grants = store.grants.filter { $0.ends > .now }
		if !grants.isEmpty {
			RowsSection(title: "Allowed for 8 hours", help: "Tools an agent may run without asking until the time shown.") {
				ForEach(grants) { grant in
					StandingRow(title: grant.toolId, detail: "\(grant.client), until \(grant.ends.formatted(date: .omitted, time: .shortened))") {
						Button("Stop") { Task { await store.stop(grant) } }
					}
				}
			}
		}
	}
}

/// A tool that runs without asking because of the user's earlier answers, with buttons to take it back.
private struct StandingRow<Buttons: View>: View {
	let title: String
	let detail: String
	@ViewBuilder let buttons: () -> Buttons

	var body: some View {
		HStack(alignment: .center, spacing: 16) {
			VStack(alignment: .leading, spacing: 2) {
				Text(title).textSelection(.enabled)
				Text(detail).font(.caption).foregroundStyle(.secondary)
			}
			Spacer(minLength: 12)
			HStack(spacing: 8) { buttons() }.controlSize(.small)
		}
		.pageRow()
	}
}

/// Whether agents may change Plugboard's settings through its own tools. Only the app changes this.
struct AgentAccessSettings: View {
	@Environment(Store.self) private var store

	private let choices: [(mode: String, title: String, detail: String)] = [
		("open", "Tightening at once, loosening asks", "Agents may turn things off, block, or mask at once; anything that lets them do more asks you."),
		("ask", "Ask me for every change", "Every change an agent asks for waits for your approval, even one that only tightens."),
		("locked", "Locked", "Agents can read Plugboard’s settings but not change them; the tools that change them are hidden."),
	]

	var body: some View {
		RowsSection(title: "Changes by agents", help: "What agents may change through Plugboard’s own tools: servers, tools, policies, tool settings, toolkits, prompts, and proposals.") {
			ForEach(choices, id: \.mode) { choice in
				ChoiceRow(title: choice.title, detail: choice.detail, chosen: store.agentChanges == choice.mode, disabled: store.agentChanges == nil) {
					Task { await store.setAgentChanges(choice.mode) }
				}
			}
			Text("Only the Plugboard app changes this, and making it looser asks for Touch ID or your password. Changes you make here and with plug always work.")
				.font(.caption)
				.foregroundStyle(.secondary)
				.padding(.top, 10)
		}
	}
}
