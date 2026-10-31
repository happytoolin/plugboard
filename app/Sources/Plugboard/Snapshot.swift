import AppKit
import SwiftUI

/// Development aid: with `PLUGBOARD_SNAPSHOT=<dir>`, save each window as a PNG a few seconds after
/// launch, then quit. The app draws its own windows, so no screen-recording permission is involved.
@MainActor enum Snapshot {
	static func runIfRequested() {
		guard let dir = ProcessInfo.processInfo.environment["PLUGBOARD_SNAPSHOT"] else { return }
		Task {
			try? await Task.sleep(for: .seconds(3))
			// Settings, drawn off screen: SwiftUI opens its window only through openSettings.
			let settings = NSWindow(contentViewController: NSHostingController(rootView: SettingsView().environment(Store.shared)))
			settings.title = "Settings"
			settings.setFrameOrigin(NSPoint(x: -10_000, y: -10_000))
			settings.orderFront(nil)
			// PLUGBOARD_SNAPSHOT_HEIGHT=<points> makes the main window taller, to see below the fold.
			if let height = ProcessInfo.processInfo.environment["PLUGBOARD_SNAPSHOT_HEIGHT"].flatMap(Double.init),
			   let main = NSApp.windows.first(where: { $0.isVisible && $0 !== settings && $0.frame.width > 100 }) {
				main.setFrame(NSRect(x: main.frame.minX, y: main.frame.maxY - height, width: main.frame.width, height: height), display: true)
			}
			try? await Task.sleep(for: .seconds(1))
			for (index, window) in NSApp.windows.enumerated() where window.isVisible && window.frame.width > 100 {
				guard let view = window.contentView?.superview ?? window.contentView,
				      let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds)
				else { continue }
				view.cacheDisplay(in: view.bounds, to: rep)
				let name = window.title.isEmpty ? "window-\(index)" : window.title.replacingOccurrences(of: "/", with: "-")
				try? rep.representation(using: .png, properties: [:])?.write(to: URL(filePath: dir).appending(path: "\(name).png"))
			}
			NSApp.terminate(nil)
		}
	}
}
