// Draws Plugboard's app icon and writes AppIcon.icns: swift scripts/make-icon.swift <out-dir>
// The same plug as the sign-in pages' logo, on the macOS icon grid (an 824 pt rounded square in 1024).
import AppKit

let out = URL(filePath: CommandLine.arguments.dropFirst().first ?? ".")
let iconset = out.appending(path: "AppIcon.iconset")
try? FileManager.default.removeItem(at: iconset)
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)

func draw(_ pixels: Int) -> Data {
	let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
	NSGraphicsContext.saveGraphicsState()
	NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
	let scale = CGFloat(pixels) / 1024
	let transform = NSAffineTransform()
	transform.scale(by: scale)
	transform.concat()

	// The tile: a soft shadow, a blue-to-violet gradient, a faint highlight at the top.
	let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
	let path = NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185)
	let shadow = NSShadow()
	shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
	shadow.shadowBlurRadius = 28
	shadow.shadowOffset = NSSize(width: 0, height: -12)
	NSGraphicsContext.saveGraphicsState()
	shadow.set()
	NSColor(red: 0.20, green: 0.45, blue: 0.95, alpha: 1).setFill()
	path.fill()
	NSGraphicsContext.restoreGraphicsState()
	NSGradient(colors: [NSColor(red: 0.42, green: 0.25, blue: 0.85, alpha: 1), NSColor(red: 0.20, green: 0.45, blue: 0.95, alpha: 1)])?.draw(in: path, angle: 90)
	NSGradient(colors: [NSColor.white.withAlphaComponent(0.18), NSColor.white.withAlphaComponent(0)])?.draw(in: NSBezierPath(roundedRect: NSRect(x: 100, y: 512, width: 824, height: 412), xRadius: 185, yRadius: 185), angle: -90)

	// The plug, from the 64-unit logo: two prongs, a rounded body, a cable. Units are top-down there.
	let unit: CGFloat = 824 / 64
	func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> NSRect {
		NSRect(x: 100 + x * unit, y: 924 - (y + h) * unit, width: w * unit, height: h * unit)
	}
	NSColor.white.setFill()
	NSBezierPath(roundedRect: rect(24, 11, 5, 13), xRadius: 2.5 * unit, yRadius: 2.5 * unit).fill()
	NSBezierPath(roundedRect: rect(35, 11, 5, 13), xRadius: 2.5 * unit, yRadius: 2.5 * unit).fill()
	let body = NSBezierPath()
	let top = 924 - 24 * unit
	let mid = 924 - 32 * unit
	body.move(to: NSPoint(x: 100 + 18 * unit, y: top))
	body.line(to: NSPoint(x: 100 + 46 * unit, y: top))
	body.line(to: NSPoint(x: 100 + 46 * unit, y: mid))
	body.appendArc(withCenter: NSPoint(x: 100 + 32 * unit, y: mid), radius: 14 * unit, startAngle: 0, endAngle: 180, clockwise: true)
	body.close()
	body.fill()
	NSBezierPath(roundedRect: rect(29, 43, 6, 11), xRadius: 3 * unit, yRadius: 3 * unit).fill()

	NSGraphicsContext.restoreGraphicsState()
	return rep.representation(using: .png, properties: [:])!
}

for base in [16, 32, 128, 256, 512] {
	try draw(base).write(to: iconset.appending(path: "icon_\(base)x\(base).png"))
	try draw(base * 2).write(to: iconset.appending(path: "icon_\(base)x\(base)@2x.png"))
}
let iconutil = Process()
iconutil.executableURL = URL(filePath: "/usr/bin/iconutil")
iconutil.arguments = ["-c", "icns", iconset.path(percentEncoded: false), "-o", out.appending(path: "AppIcon.icns").path(percentEncoded: false)]
try iconutil.run()
iconutil.waitUntilExit()
try? FileManager.default.removeItem(at: iconset)
exit(iconutil.terminationStatus)
