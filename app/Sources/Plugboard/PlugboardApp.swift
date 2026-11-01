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
			// A raised hand while a call waits for the user's answer; an empty panel while it's down.
			if !store.approvals.isEmpty {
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
			ForEach(Array(Page.allCases.enumerated()), id: \.element) { index, page in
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
		case .servers: .servers(nil)
		case .activity: .activity(nil)
		case .agents: .agents
		case .discover: .discover(nil)
		}
	}
}

final class AppDelegate: NSObject, NSApplicationDelegate {
	@MainActor func applicationDidFinishLaunching(_ notification: Notification) {
		// Info.plist starts the app as a menu bar app (LSUIElement), so hiding the Dock icon never flashes it.
		if UserDefaults.standard.object(forKey: Pref.showInDock) as? Bool ?? true { NSApp.setActivationPolicy(.regular) }
		Store.shared.start()
		Snapshot.runIfRequested()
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
		if !store.approvals.isEmpty {
			Button("Review \(plural(store.approvals.count, "Request"))…") {
				ApprovalPanel.shared.show()
				NSApp.activate()
			}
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
					Label { Text("\(server.name) — Sign In…") } icon: { Image(nsImage: menuIcon(server)) }
				}
			} else {
				Button { show(.servers, highlight: server.name) } label: {
					Label { Text("\(server.name) — \(server.tools.map { plural($0, "tool") } ?? server.statusText)") } icon: { Image(nsImage: menuIcon(server)) }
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

struct SettingsView: View {
	@Environment(Store.self) private var store
	@AppStorage(Pref.showInDock) private var showInDock = true
	@AppStorage(Pref.showInMenuBar) private var showInMenuBar = true
	@State private var openAtLogin = SMAppService.mainApp.status == .enabled

	var body: some View {
		Form {
			Section {
				// One of the two always stays on, or the app could not be reached.
				Toggle("Show in Dock", isOn: $showInDock).disabled(showInDock && !showInMenuBar)
				Toggle("Show in menu bar", isOn: $showInMenuBar).disabled(showInMenuBar && !showInDock)
				Toggle("Open at login", isOn: $openAtLogin)
			}
			Section {
				Picker("Tools without a rule", selection: Binding(get: { store.policyDefault }, set: { level in Task { await store.setDefaultPolicy(level) } })) {
					Text("Follow the tool’s hints").tag("auto")
					Text("Allow").tag("allow")
					Text("Ask first").tag("ask")
					Text("Block").tag("deny")
				}
				.help("Hints: tools that only read are allowed, and ones that change data ask. A call that asks waits for you in a panel and is denied after 2 minutes. Set single tools on each server’s page.")
			} header: {
				Text("Approvals")
			}
			Section {
				Picker("Changes by agents", selection: Binding(get: { store.agentChanges ?? "open" }, set: { mode in Task { await store.setAgentChanges(mode) } })) {
					Text("Tightening at once, loosening asks").tag("open")
					Text("Ask me for every change").tag("ask")
					Text("Locked").tag("locked")
				}
				.disabled(store.agentChanges == nil)
				.help("What agents may change in Plugboard through its own tools: servers, tools, policies, profiles, tool settings, and proposals. Locked hides those tools from agents; they can still read settings. Only this window changes it, and loosening it asks for Touch ID or your password.")
			} header: {
				Text("Agents")
			} footer: {
				if store.agentChanges == "locked" {
					Text("Agents can read Plugboard’s settings but not change them. Changes you make here and with plug still work.")
						.font(.caption)
						.foregroundStyle(.secondary)
				}
			}
			Section("Daemon") {
				LabeledContent("Status") {
					switch store.daemon {
					case let .online(version): Text("Running, version \(version)")
					case .offline: Text("Not running")
					case .checking: Text("Checking…")
					}
				}
				if let endpoint = store.endpoint {
					LabeledContent("Agents connect to") {
						Text(endpoint.absoluteString).textSelection(.enabled)
					}
				}
				HStack {
					Button("Open Config") { NSWorkspace.shared.open(Paths.config) }
					Button("Open Logs") { NSWorkspace.shared.open(Paths.logs) }
				}
			}
		}
		.formStyle(.grouped)
		.frame(width: 440)
		.fixedSize(horizontal: false, vertical: true)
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
	}
}
