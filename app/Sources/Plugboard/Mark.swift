import AppKit

/// Plugboard's mark at menu bar size: the app icon's patch panel, one cable plugged in. A template
/// image, so it takes the menu bar's color. When Plugboard isn't running the panel is empty.
@MainActor
enum Mark {
	static let plugged = draw(plugged: true)
	static let unplugged = draw(plugged: false)

	private static func draw(plugged: Bool) -> NSImage {
		let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
			NSColor.black.set()
			let from = NSPoint(x: 3, y: 3)
			let to = NSPoint(x: 15, y: 9)
			for x in [3, 9, 15] as [CGFloat] {
				for y in [3, 9, 15] as [CGFloat] {
					let spot = NSPoint(x: x, y: y)
					if plugged && (spot == from || spot == to) { continue }
					let jack = NSBezierPath(ovalIn: NSRect(x: x - 1.7, y: y - 1.7, width: 3.4, height: 3.4))
					jack.lineWidth = 1.1
					jack.stroke()
				}
			}
			guard plugged else { return true }
			let cable = NSBezierPath()
			cable.move(to: from)
			cable.curve(to: to, controlPoint1: NSPoint(x: 3, y: 12.5), controlPoint2: NSPoint(x: 15, y: 14))
			cable.lineWidth = 1.7
			cable.lineCapStyle = .round
			cable.stroke()
			for end in [from, to] {
				NSBezierPath(ovalIn: NSRect(x: end.x - 2.4, y: end.y - 2.4, width: 4.8, height: 4.8)).fill()
			}
			return true
		}
		image.isTemplate = true
		image.accessibilityDescription = plugged ? "Plugboard" : "Plugboard isn’t running"
		return image
	}
}
