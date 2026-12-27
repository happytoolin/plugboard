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
			Text("Plugboard’s background service is stopped")
			Button("Start Plugboard") { Task { await store.startDaemon() } }
		case .checking:
			Text("Connecting to Plugboard…")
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
