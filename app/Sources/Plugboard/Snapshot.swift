import AppKit
import SwiftUI

/// Development aid: with `PLUGBOARD_SNAPSHOT=<dir>`, save each window as a PNG a few seconds after
/// launch, then quit. The app draws its own windows, so no screen-recording permission is involved.
/// With `PLUGBOARD_BENCH=1` (and `PLUGBOARD_FIXTURES=stress`) it times each page instead (Fixtures).
@MainActor enum Snapshot {
	/// Running to take snapshots: views that draw in ways a snapshot can't capture draw plainly.
	static let active = ProcessInfo.processInfo.environment["PLUGBOARD_SNAPSHOT"] != nil

	static func runIfRequested() {
		guard let dir = ProcessInfo.processInfo.environment["PLUGBOARD_SNAPSHOT"] else { return }
		Task {
			try? await Task.sleep(for: .seconds(3))
			if ProcessInfo.processInfo.environment["PLUGBOARD_BENCH"] != nil {
				await Fixtures.bench(into: URL(filePath: dir))
				NSApp.terminate(nil)
				return
			}
			// Settings, drawn off screen: SwiftUI opens its window only through openSettings.
			let settings = NSWindow(contentViewController: NSHostingController(rootView: SettingsView().environment(Store.shared)))
			settings.title = "Settings"
			settings.setFrameOrigin(NSPoint(x: -10_000, y: -10_000))
			settings.orderFront(nil)
			// The sidebar again, in a plain window: in the main window it sits on glass a snapshot can't draw.
			let sidebar = NSWindow(contentViewController: NSHostingController(rootView: Sidebar(search: ProcessInfo.processInfo.environment["PLUGBOARD_SNAPSHOT_SEARCH"] ?? "").environment(Store.shared).frame(width: 250, height: 520)))
			sidebar.title = "Sidebar"
			sidebar.setFrameOrigin(NSPoint(x: -10_000, y: -12_000))
			sidebar.orderFront(nil)
			// PLUGBOARD_SNAPSHOT_HEIGHT=<points> makes the main window taller, to see below the fold.
			if let height = ProcessInfo.processInfo.environment["PLUGBOARD_SNAPSHOT_HEIGHT"].flatMap(Double.init),
			   let main = NSApp.windows.first(where: { $0.isVisible && $0 !== settings && $0.frame.width > 100 }) {
				main.setFrame(NSRect(x: main.frame.minX, y: main.frame.maxY - height, width: main.frame.width, height: height), display: true)
			}
			try? await Task.sleep(for: .seconds(1))
			for (index, window) in NSApp.windows.enumerated() where window.isVisible && window.frame.width > 100 {
				let name = window.title.isEmpty ? "window-\(index)" : window.title.replacingOccurrences(of: "/", with: "-")
				capture(window, to: URL(filePath: dir).appending(path: "\(name).png"))
			}
			NSApp.terminate(nil)
		}
	}

	/// The window, title bar included, as a PNG.
	static func capture(_ window: NSWindow, to url: URL) {
		guard let view = window.contentView?.superview ?? window.contentView,
		      let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds)
		else { return }
		view.cacheDisplay(in: view.bounds, to: rep)
		try? rep.representation(using: .png, properties: [:])?.write(to: url)
	}
}
