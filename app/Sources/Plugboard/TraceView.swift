import SwiftUI

/// What a run called, in order, on one time line: each span a row with its server, its name, how
/// long it took, and a bar for when it ran. A click opens what went in and what came out; a call that
/// failed opens by itself, since why it failed is what you came for. The plumbing (the agent bridge,
/// the HTTP and MCP requests) stays hidden until asked for, in the menu.
struct TraceView: View {
	let trace: Trace
	@State private var plumbing = false
	@State private var tree: TraceTree?
	@State private var collapsed: Set<String> = []
	@State private var opened: Set<String> = []
	@State private var width: CGFloat = 0

	var body: some View {
		OfferedWidth {
			content
		}
		.onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
		.padding(12)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 10))
		.task(id: plumbing) { build() }
	}

	private var content: some View {
		VStack(alignment: .leading, spacing: 10) {
			header
			if let tree {
				calls(tree)
			} else {
				ProgressView().controlSize(.small)
			}
		}
	}

	private func build() {
		let built = TraceTree(trace: trace, showAll: plumbing)
		tree = built
		var first = built.allNodes.first { $0.span.failed && $0.span.server != nil }
		// PLUGBOARD_EXPAND=2 opens the first call (for snapshots of a call's detail).
		if first == nil, ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] == "2" {
			first = built.allNodes.first { $0.span.server != nil }
		}
		if let first, opened.isEmpty { opened.insert(first.span.id) }
	}

	private var header: some View {
		let calls = tree?.shown.filter { $0.node.span.server != nil } ?? []
		let failed = calls.filter(\.node.span.failed).count
		return HStack(alignment: .firstTextBaseline, spacing: 8) {
			Text("Calls").font(.headline)
			if tree != nil {
				Text(calls.isEmpty ? "no tool calls" : plural(calls.count, "call")).font(.caption).foregroundStyle(.secondary)
				if failed > 0 { Text("\(failed) failed").font(.caption.weight(.medium)).foregroundStyle(.red) }
			}
			Spacer(minLength: 8)
			Menu {
				Toggle("Show Plumbing", isOn: $plumbing)
				Divider()
				Button("Copy Trace ID") { copy(trace.traceId) }
				Button("Copy “plug trace show \(trace.traceId.prefix(8))”") { copy("plug trace show \(trace.traceId.prefix(8))") }
			} label: {
				Image(systemName: "ellipsis.circle")
			}
			.menuStyle(.borderlessButton)
			.menuIndicator(.hidden)
			.fixedSize()
			.help("Plumbing shows the agent bridge, the HTTP request, and the MCP request around the run")
		}
	}

	@ViewBuilder private func calls(_ tree: TraceTree) -> some View {
		let window = TimeWindow(tree: tree)
		let layout = TraceLayout(width: width)
		VStack(alignment: .leading, spacing: 0) {
			Ruler(window: window, track: layout.track, label: layout.stacked ? nil : layout.label + 8)
			Divider().padding(.top, 4)
			LazyVStack(alignment: .leading, spacing: 0) {
				ForEach(tree.lines(collapsed: collapsed, opened: opened)) { line in
					self.line(line, tree: tree, window: window, layout: layout)
				}
			}
		}
	}

	@ViewBuilder private func line(_ line: TraceLine, tree: TraceTree, window: TimeWindow, layout: TraceLayout) -> some View {
		switch line.content {
		case let .span(node):
			let id = node.span.id
			SpanRow(
				node: node,
				depth: line.depth,
				window: window,
				total: tree.total,
				layout: layout,
				collapsed: collapsed.contains(id),
				opened: opened.contains(id),
				toggleChildren: { toggle(id, $collapsed) },
				toggleDetail: { toggle(id, $opened) }
			)
		case let .more(count, sample, durations):
			HStack(spacing: 6) {
				Image(systemName: "ellipsis").foregroundStyle(.tertiary)
				Text("\(count.formatted()) more \(sample.operation)").foregroundStyle(.secondary).lineLimit(1)
				if sample.failed { Text("same error").foregroundStyle(.red) }
				if let low = durations.min(), let high = durations.max() {
					Text("\(formatMicroseconds(low))–\(formatMicroseconds(high))").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
				}
			}
			.font(.callout)
			.padding(.leading, TraceLayout.indent(line.depth) + 18)
			.padding(.vertical, 4)
		case let .detail(node):
			SpanInspector(node: node, start: tree.start)
				.id(node.span.id)
				.padding(.leading, min(TraceLayout.indent(line.depth), 120))
				.padding(.vertical, 4)
		}
	}

	private func toggle(_ id: String, _ set: Binding<Set<String>>) {
		withAnimation(Motion.standard) {
			if set.wrappedValue.contains(id) { set.wrappedValue.remove(id) } else { set.wrappedValue.insert(id) }
		}
	}
}

/// The stretch of the trace on screen: all of it, or the part zoomed in on.
struct TimeWindow {
	/// Where the trace starts, for times relative to it.
	let origin: Double
	let start: Double
	let length: Double

	init(tree: TraceTree) {
		origin = tree.start
		start = tree.start
		length = max(1, tree.total)
	}

	/// Where a stretch of time sits on a line this wide; nil when it is out of view. Cut at the
	/// edges, and at least 2 points wide, so an instant still shows.
	func place(_ from: Double, _ to: Double, in width: CGFloat) -> (x: CGFloat, width: CGFloat)? {
		guard from.isFinite, to.isFinite, width > 0 else { return nil }
		let a = (from - start) / length
		let b = (to - start) / length
		guard b >= 0, a <= 1 else { return nil }
		let low = max(0, a)
		let high = min(1, max(b, low))
		return (min(CGFloat(low) * width, width - 2), max(2, CGFloat(high - low) * width))
	}

	func fraction(_ time: Double) -> Double { (time - start) / length }
}

/// How wide the name column and the time line are. Narrow, each bar goes under its name.
struct TraceLayout {
	let width: CGFloat

	var stacked: Bool { width < 440 }
	var label: CGFloat { stacked ? width : min(max(width * 0.38, 150), 340) }
	var track: CGFloat { max(40, stacked ? width : width - label - 8) }

	/// How far a span at this depth is indented. Capped, so a deep chain stays on screen.
	static func indent(_ depth: Int) -> CGFloat { CGFloat(min(depth, 12)) * 14 }
}

/// A color for each service, the same every time (not Swift's hash, which changes each launch).
/// Plugboard's own spans are quiet; the servers it calls stand out.
enum ServiceColor {
	static func of(_ service: String) -> Color {
		switch service {
		case "plugboard": return .gray
		case "agent bridge": return .brown
		default:
			let palette: [Color] = [.blue, .purple, .teal, .indigo, .mint, .pink, .cyan, .orange]
			let sum = service.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xFFFF }
			return palette[sum % palette.count]
		}
	}
}

// MARK: - Rows

private struct Ruler: View {
	let window: TimeWindow
	let track: CGFloat
	/// The name column's width, when there is one.
	let label: CGFloat?

	var body: some View {
		HStack(spacing: 0) {
			if let label {
				Text("Call").frame(width: label, alignment: .leading)
			}
			HStack(spacing: 0) {
				let marks = track > 280 ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.5, 1]
				let offset = window.start - window.origin
				ForEach(Array(marks.enumerated()), id: \.offset) { index, mark in
					if index > 0 { Spacer(minLength: 4) }
					let time = offset + window.length * mark
					Text(time < 0.5 ? "0" : formatMicroseconds(time)).fixedSize()
				}
			}
			.frame(width: track)
		}
		.font(.caption2.monospacedDigit())
		.foregroundStyle(.secondary)
		.lineLimit(1)
	}
}

/// Thin lines at the quarters of the time line, behind the bars.
private struct GridLines: Shape {
	func path(in rect: CGRect) -> Path {
		var path = Path()
		for quarter in 1...3 {
			let x = rect.minX + rect.width * CGFloat(quarter) / 4
			path.move(to: CGPoint(x: x, y: rect.minY))
			path.addLine(to: CGPoint(x: x, y: rect.maxY))
		}
		return path
	}
}

private struct SpanRow: View {
	@Environment(Store.self) private var store
	let node: SpanNode
	let depth: Int
	let window: TimeWindow
	let total: Double
	let layout: TraceLayout
	let collapsed: Bool
	let opened: Bool
	let toggleChildren: () -> Void
	let toggleDetail: () -> Void
	@State private var hovering = false

	private var span: Trace.Span { node.span }

	var body: some View {
		Group {
			if layout.stacked {
				VStack(alignment: .leading, spacing: 3) {
					name.frame(maxWidth: .infinity, alignment: .leading)
					// Full width, not indented, so every bar lines up with the times above.
					bar
				}
			} else {
				HStack(spacing: 8) {
					name.frame(width: layout.label, alignment: .leading)
					bar
				}
			}
		}
		.padding(.vertical, 3)
		.background(opened ? Color.accentColor.opacity(0.14) : hovering ? Color.primary.opacity(0.05) : .clear, in: RoundedRectangle(cornerRadius: 5))
		.contentShape(Rectangle())
		.onTapGesture(perform: toggleDetail)
		.onHover { hovering = $0 }
		.help(spanSummary(span, total: total))
		.contextMenu {
			Button(opened ? "Close Details" : "Show Details", action: toggleDetail)
			if node.childCount > 0 { Button(collapsed ? "Expand" : "Collapse", action: toggleChildren) }
			Divider()
			Button("Copy Span ID") { copy(span.span_id) }
			Button("Copy Name") { copy(span.name) }
		}
	}

	private var name: some View {
		HStack(spacing: 5) {
			Color.clear.frame(width: TraceLayout.indent(depth), height: 1)
			if node.childCount > 0 {
				Button(action: toggleChildren) {
					Image(systemName: "chevron.right")
						.font(.caption2.weight(.semibold))
						.foregroundStyle(.secondary)
						.rotationEffect(.degrees(collapsed ? 0 : 90))
						.frame(width: 12, height: 16)
						.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				.help(collapsed ? "Show its \(plural(node.childCount, "span"))" : "Hide its spans")
			} else {
				Color.clear.frame(width: 12, height: 1)
			}
			RoundedRectangle(cornerRadius: 1.5).fill(ServiceColor.of(span.service)).frame(width: 3, height: 16)
			SpanIcon(span: span)
			Text(span.operation).fontWeight(depth == 0 ? .medium : .regular).lineLimit(1).truncationMode(.middle)
			if span.server == nil {
				Text(span.service).foregroundStyle(.tertiary).lineLimit(1)
			}
			if span.failed { Image(systemName: "xmark.circle.fill").foregroundStyle(.red) }
			if collapsed {
				Text(node.childCount.formatted())
					.font(.caption2.monospacedDigit())
					.padding(.horizontal, 5)
					.background(Color.primary.opacity(0.08), in: Capsule())
			}
			if layout.stacked {
				Spacer(minLength: 6)
				Text(span.open ? "…" : formatMicroseconds(span.duration_us ?? 0))
					.font(.caption.monospacedDigit())
					.foregroundStyle(durationColor(span.duration_us ?? 0))
			}
		}
		.font(.callout)
	}

	/// The span's bar at its place on the time line, its events as ticks,
	/// and its duration beside it (or inside, when there is no room on either side).
	private var bar: some View {
		let track = layout.track
		let place = window.place(span.start_us, span.end, in: track)
		let label: CGFloat = 52
		let duration = span.open ? "…" : formatMicroseconds(span.duration_us ?? 0)
		let color = span.failed ? Color.red : span.open ? Color.orange.opacity(0.5) : ServiceColor.of(span.service)
		return ZStack(alignment: .leading) {
			GridLines().stroke(Color.primary.opacity(0.07), lineWidth: 1)
			if let place {
				RoundedRectangle(cornerRadius: 2)
					.fill(color)
					.frame(width: place.width, height: layout.stacked ? 8 : 10)
					.offset(x: place.x)
			}
			ForEach(Array(node.events.enumerated()), id: \.offset) { _, event in
				let at = window.fraction(event.time_us)
				if at >= 0, at <= 1 {
					Rectangle()
						.fill(eventColor(event))
						.frame(width: 1.5, height: 14)
						.offset(x: track * at)
				}
			}
			if !layout.stacked, let place {
				Group {
					if place.x + place.width + 4 + label <= track {
						Text(duration).frame(width: label, alignment: .leading).offset(x: place.x + place.width + 4)
					} else if place.x >= label + 4 {
						Text(duration).frame(width: label, alignment: .trailing).offset(x: place.x - label - 4)
					} else {
						Text(duration).foregroundStyle(.white).frame(width: label, alignment: .trailing).offset(x: place.x + place.width - label - 4)
					}
				}
				.font(.caption2.monospacedDigit())
				.foregroundStyle(durationColor(span.duration_us ?? 0))
				.lineLimit(1)
			}
		}
		.frame(width: track, height: 16, alignment: .leading)
		.clipped()
	}

	private func eventColor(_ event: Trace.Event) -> Color {
		switch (event.severity_text ?? "").uppercased() {
		case "ERROR": .red
		case "WARN": .orange
		default: .primary.opacity(0.7)
		}
	}
}

/// What a span is, for its tooltip: service, operation, how long and what share of the trace, or
/// why it failed.
private func spanSummary(_ span: Trace.Span, total: Double) -> String {
	let time = span.open ? "still running" : formatMicroseconds(span.duration_us ?? 0)
	let failure = span.failed ? "\n\(shortened(span.status_message ?? span.error_type ?? "Failed", to: 200))" : ""
	return "\(span.service) · \(span.operation)\n\(time)\(failure)"
}

/// A span's icon: its server's, or what Plugboard was doing.
private struct SpanIcon: View {
	@Environment(Store.self) private var store
	let span: Trace.Span

	var body: some View {
		if let server = span.server {
			ServerIcon(name: server, kind: store.server(named: server)?.kind ?? "http", size: 14)
		} else {
			Image(systemName: span.name == "codemode execute" ? "curlybraces" : span.role == "mcp" ? "arrow.left.arrow.right" : span.kind == 1 ? "arrow.down.circle" : "circle.dotted")
				.font(.caption)
				.foregroundStyle(.secondary)
				.frame(width: 14, height: 14)
		}
	}
}

// MARK: - A call opened up

/// A span opened up: why it failed, what went in, what came out. The rest (times, ids, every
/// attribute, its events) waits under Details.
struct SpanInspector: View {
	let node: SpanNode
	/// Where the trace starts, for times relative to it.
	let start: Double
	@State private var details = false

	private var span: Trace.Span { node.span }
	/// Shown above Details, or elsewhere on the page (the script).
	private static let shownElsewhere: Set<String> = ["gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "plugboard.codemode.code"]

	var body: some View {
		let arguments = span.attributes?["gen_ai.tool.call.arguments"]?.string
		let result = span.attributes?["gen_ai.tool.call.result"]?.string
		VStack(alignment: .leading, spacing: 8) {
			if span.failed {
				Label(shortened(span.status_message ?? span.error_type ?? "Failed", to: 2_000), systemImage: "xmark.octagon.fill")
					.font(.callout)
					.foregroundStyle(.red)
					.textSelection(.enabled)
					.padding(8)
					.frame(maxWidth: .infinity, alignment: .leading)
					.background(.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
			}
			if let arguments {
				Text("Arguments").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
				CodeBlock(text: PrettyJSON.format(arguments), maxHeight: 160)
			}
			if let result {
				Text("Result").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
				if let gist = PrettyJSON.gist(result) { ReplyGist(text: gist) }
				CodeBlock(text: PrettyJSON.readable(result), maxHeight: 260)
			}
			DisclosureGroup(isExpanded: $details) {
				detail.padding(.top, 4)
			} label: {
				Text("Details").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
			}
		}
		.padding(12)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
		.overlay(alignment: .leading) {
			// The server's color down the side, tying the detail to its bar.
			UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 8).fill(ServiceColor.of(span.service)).frame(width: 3)
		}
	}

	private var detail: some View {
		let keys = (span.attributes?.objectKeys ?? []).filter { !Self.shownElsewhere.contains($0) }
		let events = node.events
		return VStack(alignment: .leading, spacing: 8) {
			Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 3) {
				field("Name", span.name)
				field("Service", span.service)
				field("Started", "+\(formatMicroseconds(max(0, span.start_us - start)))")
				field("Took", span.open ? "still running" : formatMicroseconds(span.duration_us ?? 0))
				if node.childCount > 0 { field("Own time", formatMicroseconds(node.selfTime)) }
				field("Span ID", span.span_id)
				ForEach(keys, id: \.self) { key in
					field(key, shortened(span.attributes?[key]?.string ?? "…", to: 500))
				}
			}
			if !events.isEmpty {
				VStack(alignment: .leading, spacing: 2) {
					ForEach(Array(events.enumerated()), id: \.offset) { _, event in
						HStack(spacing: 8) {
							Text("+\(formatMicroseconds(max(0, event.time_us - start)))")
								.font(.caption.monospacedDigit())
								.foregroundStyle(.secondary)
								.frame(width: 60, alignment: .leading)
							EventRow(event: event)
						}
					}
				}
			}
		}
	}

	private func field(_ name: String, _ value: String) -> some View {
		GridRow {
			Text(name).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle).frame(maxWidth: 220, alignment: .leading)
			Text(value).textSelection(.enabled).lineLimit(4)
		}
		.font(.caption.monospaced())
	}
}

/// Takes the width it is offered, whatever its content asks for, so content sized from a measured
/// width shrinks with the window instead of holding the width it measured before.
private struct OfferedWidth: Layout {
	func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
		guard let child = subviews.first else { return .zero }
		let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? child.sizeThatFits(.unspecified).width
		return CGSize(width: width, height: child.sizeThatFits(ProposedViewSize(width: width, height: proposal.height)).height)
	}

	func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
		subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
	}
}

/// A reply's own words about what happened (`PrettyJSON.gist`), above the reply. Plain, not red: the
/// server said it, and only its `isError` says whether the call failed.
struct ReplyGist: View {
	let text: String

	var body: some View {
		Label {
			Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
		} icon: {
			Image(systemName: "quote.bubble").foregroundStyle(.secondary)
		}
		.font(.callout)
		.help("What the reply itself says")
	}
}
