import AppKit
import Testing
@testable import Plugboard

@Suite("Server icons in their tiles")
struct IconTests {
	/// A 64×64 image with transparent corners, drawn by `paint`.
	private func image(_ paint: (NSRect) -> Void) -> NSImage {
		let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 64, pixelsHigh: 64, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
		NSGraphicsContext.saveGraphicsState()
		NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
		paint(NSRect(x: 0, y: 0, width: 64, height: 64))
		NSGraphicsContext.restoreGraphicsState()
		let image = NSImage(size: NSSize(width: 64, height: 64))
		image.addRepresentation(rep)
		return image
	}

	@Test func `a logo with its own background fills the tile`() {
		let square = image { NSColor.systemPurple.setFill(); $0.fill() }
		#expect(IconLook.measure(square) == IconLook(fullBleed: true))
		// Rounded corners or a circle touching the edges still count: the tile shows in the corners.
		let rounded = image { NSColor.systemOrange.setFill(); NSBezierPath(roundedRect: $0, xRadius: 14, yRadius: 14).fill() }
		#expect(IconLook.measure(rounded).fullBleed)
		let circle = image { NSColor.black.setFill(); NSBezierPath(ovalIn: $0).fill() }
		#expect(IconLook.measure(circle).fullBleed)
	}

	@Test func `a plain mark is known by its shade, a colored one is left alone`() {
		let mark = { (color: NSColor) in image { _ in color.setFill(); NSBezierPath(ovalIn: NSRect(x: 16, y: 16, width: 32, height: 32)).fill() } }
		#expect(IconLook.measure(mark(.black)) == IconLook(fullBleed: false, tone: .dark))
		#expect(IconLook.measure(mark(.white)) == IconLook(fullBleed: false, tone: .light))
		#expect(IconLook.measure(mark(.systemOrange)) == IconLook(fullBleed: false, tone: nil))
		#expect(IconLook.measure(mark(NSColor(white: 0.5, alpha: 1))) == IconLook(fullBleed: false, tone: nil))
	}

	@Test func `a mark filled with one color keeps its shape`() {
		let mark = image { _ in NSColor.black.setFill(); NSRect(x: 16, y: 16, width: 32, height: 32).fill() }
		let white = mark.filled(with: .white)
		#expect(IconLook.measure(white) == IconLook(fullBleed: false, tone: .light))
	}
}
