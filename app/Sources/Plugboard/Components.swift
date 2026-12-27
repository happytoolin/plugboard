import SwiftUI

/// The app's motion, in one place, kept short: the Mac moves little and quickly. Springs without
/// bounce, since nothing here is thrown. Pages never slide; a page fades in over the one it replaces.
/// With Reduce Motion on, layout changes happen at once and only short fades remain.
@MainActor enum Motion {
	/// Sections opening and closing, rows moving between groups.
	static var standard: Animation? { reduceMotion ? nil : .smooth(duration: 0.22) }
	/// Small changes in place: a status, a count, a row dimming.
	static var quick: Animation { reduceMotion ? .easeOut(duration: 0.12) : .smooth(duration: 0.15) }
	/// A page replacing another: the new one fades in on top, or the top one fades out to reveal the
	/// one under it. Short enough to read as instant, without a hard cut.
	static var page: Animation { .easeOut(duration: 0.15) }

	static var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
}

/// "1 tool", "1,284 tools".
func plural(_ count: Int, _ one: String, _ many: String? = nil) -> String {
	"\(count.formatted()) \(count == 1 ? one : many ?? one + "s")"
}

/// What a logo needs to sit well in a tile: whether it already fills its square (its own background,
/// like Datadog's or Linear's), and whether it is a plain dark or light mark that would vanish on a
/// tile of the same shade. Measured once per image.
struct IconLook: Equatable {
	enum Tone { case dark, light }
	var fullBleed: Bool
	var tone: Tone?

	@MainActor private static let cache = NSMapTable<NSImage, Box>.weakToStrongObjects()
	private final class Box { let look: IconLook; init(_ look: IconLook) { self.look = look } }

	@MainActor static func of(_ image: NSImage) -> IconLook {
		if let known = cache.object(forKey: image) { return known.look }
		let look = measure(image)
		cache.setObject(Box(look), forKey: image)
		return look
	}

	static func measure(_ image: NSImage) -> IconLook {
		let side = 64
		guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
		else { return IconLook(fullBleed: false) }
		NSGraphicsContext.saveGraphicsState()
		NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
		image.draw(in: NSRect(x: 0, y: 0, width: side, height: side))
		NSGraphicsContext.restoreGraphicsState()
		func alpha(_ x: Int, _ y: Int) -> CGFloat { rep.colorAt(x: x, y: y)?.alphaComponent ?? 0 }
		// Opaque at the middle of every edge: a square, rounded square, or circle with its own background.
		let fullBleed = [alpha(side / 2, 2), alpha(side / 2, side - 3), alpha(2, side / 2), alpha(side - 3, side / 2)].allSatisfy { $0 > 0.9 }
		var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, count: CGFloat = 0
		for x in stride(from: 0, to: side, by: 2) {
			for y in stride(from: 0, to: side, by: 2) {
				guard let color = rep.colorAt(x: x, y: y), color.alphaComponent > 0.5 else { continue }
				red += color.redComponent
				green += color.greenComponent
				blue += color.blueComponent
				count += 1
			}
		}
		guard !fullBleed, count > 0 else { return IconLook(fullBleed: fullBleed) }
		let average = NSColor(red: red / count, green: green / count, blue: blue / count, alpha: 1)
		guard average.saturationComponent < 0.2 else { return IconLook(fullBleed: false) }
		let luminance = 0.2126 * average.redComponent + 0.7152 * average.greenComponent + 0.0722 * average.blueComponent
		return IconLook(fullBleed: false, tone: luminance < 0.3 ? .dark : luminance > 0.85 ? .light : nil)
	}
}

extension NSImage {
	/// The image's shape in one color, drawn into a bitmap of its own (for menus, which can't tint).
	func filled(with color: NSColor, side: Int = 64) -> NSImage {
		guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
		else { return self }
		let rect = NSRect(x: 0, y: 0, width: side, height: side)
		NSGraphicsContext.saveGraphicsState()
		NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
		draw(in: rect)
		color.set()
		rect.fill(using: .sourceAtop)
		NSGraphicsContext.restoreGraphicsState()
		let image = NSImage(size: rect.size)
		image.addRepresentation(rep)
		return image
	}
}

/// A page of rows, laid out as Activity lays out its runs: a lazy stack in a scroll view on one flat
/// background, sections under quiet titles that scroll with the page, and a hairline under each row.
/// Pages use it instead of List, whose background takes the desktop's tint on macOS 26 and whose
/// section titles stick under the toolbar in a lighter band of their own.
/// What Read-only does, the same words everywhere: other tools aren't barred, they wait for the user (`decide` in
/// daemon/src/policy/policy.ts).
let readOnlyMeans = "When on, tools marked read-only run and anything else asks you first."

struct RowsPage<Content: View>: View {
	@ViewBuilder let content: () -> Content

	var body: some View {
		ScrollView {
			// Lazy: rows are made as they scroll into view, so hundreds of servers open as fast as ten.
			LazyVStack(alignment: .leading, spacing: 0) { content() }
				.padding(.horizontal, 20)
				.padding(.bottom, 20)
		}
		.blurUnderToolbar()
		.background(Color(nsColor: .controlBackgroundColor))
	}
}

/// A titled group of rows on a `RowsPage`.
struct RowsSection<Content: View>: View {
	let title: String
	var help: String?
	/// What the numbers at the right end of the rows are, when they need saying.
	var trailing: String?
	@ViewBuilder let content: () -> Content

	// A Section, not a VStack: in the page's lazy stack a section's rows are made as they scroll into
	// view, where a VStack would make all of them at once.
	var body: some View {
		Section {
			content()
		} header: {
			HStack(alignment: .firstTextBaseline) {
				Text(title)
					.font(.subheadline.weight(.semibold))
					.help(help ?? title)
				if let trailing {
					Spacer()
					Text(trailing).font(.subheadline)
				}
			}
			.foregroundStyle(.secondary)
			.padding(.top, 18)
			.padding(.bottom, 4)
			.frame(maxWidth: .infinity, alignment: .leading)
		}
	}
}

extension View {
	/// A row on a `RowsPage`: room above and below, and the hairline under it.
	func pageRow(_ spacing: CGFloat = 10) -> some View {
		VStack(spacing: 0) {
			padding(.vertical, spacing)
			Divider()
		}
	}
}

/// A logo in a tile. A logo with its own background fills the tile to the edges; one without sits on a
/// soft tile that follows light and dark mode. A plain black mark turns white in dark mode (and a plain
/// white one black in light mode), so it never disappears.
struct LogoTile: View {
	let image: NSImage
	let size: CGFloat
	@Environment(\.colorScheme) private var scheme

	var body: some View {
		let look = IconLook.of(image)
		let flip = (look.tone == .dark && scheme == .dark) || (look.tone == .light && scheme == .light)
		ZStack {
			Rectangle().fill(.fill.quaternary)
			if look.fullBleed {
				Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fill)
			} else if flip {
				Image(nsImage: image).renderingMode(.template).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
					.foregroundStyle(scheme == .dark ? Color.white : Color.black)
					.padding(size * 0.14)
			} else {
				Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit).padding(size * 0.14)
			}
		}
		.frame(width: size, height: size)
	}
}

extension View {
	/// The toolbar edge System Settings has on macOS 26+: flat while the page is at the top, and the
	/// toolbar's blurred bar, with its hairline, once the page scrolls under it. On macOS 26 the
	/// toolbar's background is that bar. AppKit shows it only while one of its own scroll views is
	/// scrolled, but SwiftUI's scroll views and forms aren't AppKit's, so it would stay on at the top.
	/// This shows it from the page's scroll position instead. Put it on the scroll view.
	func blurUnderToolbar() -> some View { modifier(BlurUnderToolbar()) }
}

private struct BlurUnderToolbar: ViewModifier {
	@State private var scrolled = false

	func body(content: Content) -> some View {
		if #available(macOS 26, *) {
			content
				.scrollEdgeEffectStyle(.hard, for: .top)
				.onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 0.5 } action: { _, now in
					scrolled = now
				}
				.toolbarBackgroundVisibility(scrolled ? .visible : .hidden, for: .windowToolbar)
		} else {
			content
		}
	}
}

extension View {
	/// The rounded square every icon in the app shares, with a hairline edge.
	func iconShape(_ size: CGFloat) -> some View {
		frame(width: size, height: size)
			.clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
			.overlay(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous).strokeBorder(.separator.opacity(0.6), lineWidth: 0.5))
	}
}

/// A server's icon: its own (from the daemon), else a monogram on a color of its own, else a symbol.
struct ServerIcon: View {
	@Environment(Store.self) private var store
	let name: String
	var kind = "http"
	var size: CGFloat = 28

	var body: some View {
		Group {
			if let image = store.icons[name] {
				LogoTile(image: image, size: size)
			} else if kind == "stdio" {
				Image(systemName: "terminal.fill")
					.font(.system(size: size * 0.45, weight: .semibold))
					.foregroundStyle(.white)
					.frame(maxWidth: .infinity, maxHeight: .infinity)
					.background(Color.gray)
			} else {
				Text(store.title(of: name).prefix(1).uppercased())
					.font(.system(size: size * 0.5, weight: .bold, design: .rounded))
					.foregroundStyle(.white)
					.frame(maxWidth: .infinity, maxHeight: .infinity)
					.background(monogramColor)
			}
		}
		.iconShape(size)
	}

	/// The same name always gets the same color.
	private var monogramColor: Color {
		let palette: [Color] = [.blue, .purple, .pink, .orange, .teal, .indigo, .mint, .cyan]
		let hash = name.unicodeScalars.reduce(5381) { ($0 &* 33) &+ Int($1.value) }
		// magnitude, not abs: abs(Int.min) traps.
		return palette[Int(hash.magnitude % UInt(palette.count))]
	}
}

/// A status as a dot and a word, the way Mail and Settings show one. The word takes the color only
/// when the user has to act; otherwise it stays quiet.
struct StatusLabel: View {
	let text: String
	let color: Color
	var prominent = false

	var body: some View {
		HStack(spacing: 5) {
			Circle().fill(color).frame(width: 7, height: 7)
			Text(text)
				.foregroundStyle(prominent ? color : Color.secondary)
				.fontWeight(prominent ? .medium : .regular)
				.contentTransition(.interpolate)
		}
		.animation(Motion.quick, value: text)
	}
}

/// A colored capsule with a word: the status at a glance, and not only by color.
struct StatusPill: View {
	let text: String
	let color: Color

	var body: some View {
		HStack(spacing: 5) {
			Circle().fill(color).frame(width: 6, height: 6)
			Text(text)
		}
		.font(.caption.weight(.medium))
		.padding(.horizontal, 8)
		.padding(.vertical, 3)
		.background(color.opacity(0.14), in: Capsule())
		.foregroundStyle(color)
	}
}

struct Chip: View {
	let text: String
	var symbol: String?
	var color: Color = .secondary

	var body: some View {
		HStack(spacing: 4) {
			if let symbol { Image(systemName: symbol) }
			Text(text).lineLimit(1)
		}
		.font(.caption)
		.padding(.horizontal, 7)
		.padding(.vertical, 2)
		.background(.quaternary.opacity(0.6), in: Capsule())
		.foregroundStyle(color)
		// A chip keeps its words on one line rather than wrapping inside the capsule.
		.fixedSize()
	}
}

/// A section that opens on click, with the same chevron as the rows around it.
struct Collapsible<Content: View>: View {
	let title: String
	var detail: String?
	@State private var open: Bool
	@ViewBuilder let content: () -> Content

	init(_ title: String, detail: String? = nil, open: Bool = false, @ViewBuilder content: @escaping () -> Content) {
		self.title = title
		self.detail = detail
		_open = State(initialValue: open)
		self.content = content
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 6) {
			Button {
				withAnimation(Motion.standard) { open.toggle() }
			} label: {
				HStack(spacing: 6) {
					Image(systemName: "chevron.right")
						.font(.caption2.weight(.semibold))
						.foregroundStyle(.secondary)
						.rotationEffect(.degrees(open ? 90 : 0))
						.frame(width: 10)
					Text(title).font(.callout.weight(.medium))
					if let detail { Text(detail).font(.caption).foregroundStyle(.secondary) }
				}
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			if open { content().padding(.leading, 16) }
		}
	}
}

extension Server {
	var color: Color { Color(nsColor: statusColor) }
}

/// 840µs, 12ms, 1.2s, 2m03s, 3h05m. Negative, broken, or absurd values (clock skew, a corrupt
/// record) read as "?" instead of crashing on the conversion to a whole number.
func formatMicroseconds(_ us: Double) -> String {
	guard us.isFinite, us >= 0, us < 1e15 else { return "?" }
	if us < 1000 { return "\(Int(us.rounded()))µs" }
	if us < 1_000_000 { return "\(Int((us / 1000).rounded()))ms" }
	if us < 60_000_000 { return String(format: "%.1fs", us / 1_000_000) }
	let seconds = Int((us / 1_000_000).rounded())
	if seconds < 3600 { return String(format: "%dm%02ds", seconds / 60, seconds % 60) }
	return String(format: "%dh%02dm", seconds / 3600, seconds % 3600 / 60)
}

/// A whole number as text, when the value is one and fits; nil for fractions, NaN, and numbers too
/// big for an Int (converting those would crash).
func wholeNumberText(_ value: Double) -> String? {
	guard value.isFinite, value.rounded() == value, abs(value) < 9e15 else { return nil }
	return String(Int(value))
}

/// Text cut to `limit` characters, saying how much was left out. Drawing megabytes of text in one
/// Text stalls the window, and the full value stays available to copy.
func shortened(_ text: String, to limit: Int) -> String {
	// The byte count is free; counting characters in a megabyte is not.
	guard text.utf8.count > limit, let end = text.index(text.startIndex, offsetBy: limit, limitedBy: text.endIndex), end < text.endIndex else { return text }
	let rest = ByteCountFormatter.string(fromByteCount: Int64(text.utf8.count - text[..<end].utf8.count), countStyle: .file)
	return "\(text[..<end])… (\(rest) more)"
}

/// Durations: quick ones quiet, slow ones loud.
func durationColor(_ us: Double) -> Color {
	if us >= 10_000_000 { return .red }
	if us >= 1_000_000 { return .orange }
	return .secondary
}

@MainActor func copy(_ text: String) {
	NSPasteboard.general.clearContents()
	NSPasteboard.general.setString(text, forType: .string)
}

/// Views in rows, each row as full as it fits.
struct FlowLayout: Layout {
	var spacing: CGFloat = 8
	var lineSpacing: CGFloat = 4

	func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
		arrange(subviews, in: proposal.width ?? .infinity).size
	}

	func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
		for (view, point) in zip(subviews, arrange(subviews, in: bounds.width).points) {
			view.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: .unspecified)
		}
	}

	private func arrange(_ subviews: Subviews, in width: CGFloat) -> (points: [CGPoint], size: CGSize) {
		var points: [CGPoint] = []
		var x: CGFloat = 0
		var y: CGFloat = 0
		var line: CGFloat = 0
		var widest: CGFloat = 0
		for view in subviews {
			let size = view.sizeThatFits(.unspecified)
			if x > 0, x + size.width > width {
				x = 0
				y += line + lineSpacing
				line = 0
			}
			points.append(CGPoint(x: x, y: y))
			x += size.width + spacing
			line = max(line, size.height)
			widest = max(widest, x - spacing)
		}
		return (points, CGSize(width: widest, height: y + line))
	}
}
