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
				.frame(minWidth: 560, minHeight: 360)
		}
		.defaultSize(width: 720, height: 480)
		// Menu bar only: start quietly, without the window.
		.defaultLaunchBehavior(UserDefaults.standard.object(forKey: Pref.showInDock) as? Bool ?? true ? .presented : .suppressed)

		MenuBarExtra(isInserted: $showInMenuBar) {
			MenuBarMenu().environment(store)
		} label: {
			Image(systemName: store.daemon == .offline ? "powerplug" : "powerplug.fill")
		}

		Settings {
			SettingsView().environment(store)
		}
	}
}

final class AppDelegate: NSObject, NSApplicationDelegate {
	@MainActor func applicationDidFinishLaunching(_ notification: Notification) {
		// Info.plist starts the app as a menu bar app (LSUIElement), so hiding the Dock icon never flashes it.
		if UserDefaults.standard.object(forKey: Pref.showInDock) as? Bool ?? true { NSApp.setActivationPolicy(.regular) }
		NSApp.applicationIconImage = appIcon()
		Store.shared.start()
		Snapshot.runIfRequested()
	}

	/// A menu bar app keeps running when its window closes.
	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

/// The menu under the menu bar icon: a plain native menu.
struct MenuBarMenu: View {
	@Environment(Store.self) private var store
	@Environment(\.openWindow) private var openWindow
	@Environment(\.openSettings) private var openSettings

	var body: some View {
		switch store.daemon {
		case .online:
			Text("\(store.readyCount) of \(store.enabledServers.count) servers ready")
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
					Label { Text("\(server.name) — Sign In…") } icon: { Image(nsImage: dot(server.statusColor)) }
				}
			} else {
				Button { show() } label: {
					Label { Text("\(server.name) — \(server.statusText)") } icon: { Image(nsImage: dot(server.statusColor)) }
				}
			}
		}
		if !store.enabledServers.isEmpty { Divider() }
		Button("Open Plugboard") { show() }.keyboardShortcut("o")
		Button("Refresh Tools") { Task { await store.refresh() } }
			.keyboardShortcut("r")
			.disabled(store.daemon == .offline)
		Button("Settings…") {
			NSApp.activate()
			openSettings()
		}
		.keyboardShortcut(",")
		Divider()
		Button("Quit Plugboard") { NSApp.terminate(nil) }.keyboardShortcut("q")
	}

	private func show() {
		openWindow(id: "main")
		NSApp.activate()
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
			} footer: {
				Text("Without the Dock icon, Plugboard lives in the menu bar.")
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
				store.alert = "Could not change the login item: \(error.localizedDescription)"
				openAtLogin = SMAppService.mainApp.status == .enabled
			}
		}
	}
}

/// A colored dot for menu items; menus draw template images in one color, so this one is not a template.
@MainActor func dot(_ color: NSColor) -> NSImage {
	let image = NSImage(size: NSSize(width: 10, height: 10), flipped: false) { rect in
		color.setFill()
		NSBezierPath(ovalIn: rect.insetBy(dx: 1.5, dy: 1.5)).fill()
		return true
	}
	image.isTemplate = false
	return image
}

/// The Dock icon, drawn rather than shipped: a rounded square with the plug symbol.
@MainActor func appIcon() -> NSImage {
	NSImage(size: NSSize(width: 512, height: 512), flipped: false) { rect in
		let square = rect.insetBy(dx: 50, dy: 50)
		let path = NSBezierPath(roundedRect: square, xRadius: 92, yRadius: 92)
		NSGradient(starting: NSColor(red: 0.20, green: 0.45, blue: 0.95, alpha: 1), ending: NSColor(red: 0.42, green: 0.25, blue: 0.85, alpha: 1))?.draw(in: path, angle: -90)
		let config = NSImage.SymbolConfiguration(pointSize: 220, weight: .semibold).applying(.init(paletteColors: [.white]))
		if let symbol = NSImage(systemSymbolName: "powerplug.fill", accessibilityDescription: nil)?.withSymbolConfiguration(config) {
			let size = symbol.size
			symbol.draw(in: NSRect(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2, width: size.width, height: size.height))
		}
		return true
	}
}
