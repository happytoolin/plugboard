import SwiftUI

/// A server's icon: its own (from the daemon), else a monogram on a color of its own, else a symbol.
struct ServerIcon: View {
	@Environment(Store.self) private var store
	let name: String
	var kind = "http"
	var size: CGFloat = 28

	var body: some View {
		Group {
			if let image = store.icons[name] {
				Image(nsImage: image)
					.resizable()
					.interpolation(.high)
					.aspectRatio(contentMode: .fit)
					.padding(size * 0.12)
					.background(.white)
			} else if kind == "stdio" {
				Image(systemName: "terminal.fill")
					.font(.system(size: size * 0.45, weight: .semibold))
					.foregroundStyle(.white)
					.frame(maxWidth: .infinity, maxHeight: .infinity)
					.background(Color.gray.gradient)
			} else {
				Text(name.prefix(1).uppercased())
					.font(.system(size: size * 0.5, weight: .bold, design: .rounded))
					.foregroundStyle(.white)
					.frame(maxWidth: .infinity, maxHeight: .infinity)
					.background(monogramColor.gradient)
			}
		}
		.frame(width: size, height: size)
		.clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
		.overlay(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous).strokeBorder(.separator.opacity(0.6), lineWidth: 0.5))
	}

	/// The same name always gets the same color.
	private var monogramColor: Color {
		let palette: [Color] = [.blue, .purple, .pink, .orange, .teal, .indigo, .mint, .cyan]
		let hash = name.unicodeScalars.reduce(5381) { ($0 &* 33) &+ Int($1.value) }
		return palette[abs(hash) % palette.count]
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
			Text(text)
		}
		.font(.caption)
		.padding(.horizontal, 7)
		.padding(.vertical, 2)
		.background(.quaternary.opacity(0.6), in: Capsule())
		.foregroundStyle(color)
	}
}

/// A big number with a label, for the top of a page.
struct SummaryTile: View {
	let value: String
	let label: String
	let symbol: String
	let color: Color

	var body: some View {
		HStack(spacing: 12) {
			Image(systemName: symbol)
				.font(.title2)
				.foregroundStyle(color)
				.frame(width: 36, height: 36)
				.background(color.opacity(0.14), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
			VStack(alignment: .leading, spacing: 0) {
				Text(value).font(.title2.weight(.semibold)).monospacedDigit()
				Text(label).font(.callout).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
			}
			Spacer(minLength: 0)
		}
		.padding(12)
		.background(.background.secondary, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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
				withAnimation(.snappy) { open.toggle() }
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

/// Where a span sits on its trace's time line: a track with a bar.
struct WaterfallBar: View {
	/// Start and length as fractions of the trace.
	let start: Double
	let length: Double
	let color: Color
	var dashed = false

	var body: some View {
		GeometryReader { geometry in
			let width = geometry.size.width
			ZStack(alignment: .leading) {
				Capsule().fill(.quaternary.opacity(0.5)).frame(height: 4)
				Capsule()
					.fill(color.opacity(dashed ? 0.45 : 1))
					.frame(width: max(3, width * min(1, length)), height: 6)
					.offset(x: width * min(max(0, start), 0.99))
			}
			.frame(maxHeight: .infinity)
		}
		.frame(width: 140, height: 14)
	}
}

extension Server {
	var color: Color { Color(nsColor: statusColor) }
}

/// 840µs, 12ms, 1.2s, 2m03s.
func formatMicroseconds(_ us: Double) -> String {
	if us < 1000 { return "\(Int(us.rounded()))µs" }
	if us < 1_000_000 { return "\(Int((us / 1000).rounded()))ms" }
	if us < 60_000_000 { return String(format: "%.1fs", us / 1_000_000) }
	let seconds = Int((us / 1_000_000).rounded())
	return String(format: "%dm%02ds", seconds / 60, seconds % 60)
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
