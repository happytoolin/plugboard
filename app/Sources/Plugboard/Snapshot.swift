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
		// PLUGBOARD_SNAPSHOT_LOOK=dark or light: the same pictures whatever this Mac is set to.
		switch ProcessInfo.processInfo.environment["PLUGBOARD_SNAPSHOT_LOOK"] {
		case "dark": NSApp.appearance = NSAppearance(named: .darkAqua)
		case "light": NSApp.appearance = NSAppearance(named: .aqua)
		default: break
		}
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
			// PLUGBOARD_SNAPSHOT_HEIGHT and _WIDTH=<points> resize the main window, to see below the fold
			// or a wide layout.
			let environment = ProcessInfo.processInfo.environment
			let height = environment["PLUGBOARD_SNAPSHOT_HEIGHT"].flatMap(Double.init)
			let width = environment["PLUGBOARD_SNAPSHOT_WIDTH"].flatMap(Double.init)
			if height != nil || width != nil, let main = NSApp.windows.first(where: { $0.isVisible && $0 !== settings && $0 !== sidebar && $0.frame.width > 100 }) {
				let size = NSSize(width: width ?? main.frame.width, height: height ?? main.frame.height)
				main.setFrame(NSRect(x: main.frame.minX, y: main.frame.maxY - size.height, width: size.width, height: size.height), display: true)
			}
			try? await Task.sleep(for: .seconds(1))
			for (index, window) in NSApp.windows.enumerated() where window.isVisible && window.frame.width > 100 {
				let name = window.title.isEmpty ? "window-\(index)" : window.title.replacingOccurrences(of: "/", with: "-")
				capture(window, to: URL(filePath: dir).appending(path: "\(name).png"))
			}
			NSApp.terminate(nil)
		}
	}

	/// A sidebar's glass is drawn by the system, not the app: in a picture the selected row comes out
	/// black, and the list another shade than what is around it. In their place, the color AppKit gives
	/// the same selection without glass, and the window's own background.
	static func flattenGlass(in window: NSWindow) {
		func visit(_ view: NSView) {
			if let glass = view as? NSVisualEffectView, glass.material == .sidebar { glass.isHidden = true }
			if let glass = view as? NSVisualEffectView, glass.material == .selection, !glass.isHidden, let row = glass.superview {
				glass.isHidden = true
				row.addSubview(SelectionFill(frame: glass.frame), positioned: .below, relativeTo: glass)
			}
			view.subviews.forEach(visit)
		}
		if let view = window.contentView { visit(view) }
	}

	private final class SelectionFill: NSView {
		override func draw(_ dirtyRect: NSRect) {
			NSColor.unemphasizedSelectedContentBackgroundColor.setFill()
			NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8).fill()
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
