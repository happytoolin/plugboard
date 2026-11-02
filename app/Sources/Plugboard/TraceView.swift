import SwiftUI

/// A run's trace, after Datadog's and Jaeger's trace views:
/// - three ways to look at it: a waterfall (spans as a tree with bars on one time axis), a flame
///   graph (spans stacked by depth), and a span list (spans grouped by operation);
/// - each service's share of the time;
/// - a minimap to drag across and zoom;
/// - the critical path drawn on the bars;
/// - a span opened up in tabs (overview, attributes, events).
///
/// The plumbing (the agent bridge, the HTTP and MCP requests) stays hidden until asked for.
struct TraceView: View {
	let trace: Trace
	@State private var mode = TraceMode.initial
	@State private var plumbing = false
	@State private var tree: TraceTree?
	@State private var collapsed: Set<String> = []
	@State private var opened: Set<String> = []
	@State private var selected: String?
	@State private var expandedGroups: Set<String> = []
	@State private var query = ""
	@State private var highlight: String?
	@State private var errorsOnly = false
	@State private var showCritical = true
	@State private var zoom: ClosedRange<Double> = 0...1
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
				let window = TimeWindow(tree: tree, zoom: zoom)
				controls(tree)
				ServiceBreakdown(shares: tree.services, total: tree.selfTotal, width: width, highlight: $highlight)
				if mode != .list {
					Minimap(tree: tree, zoom: $zoom)
				}
				switch mode {
				case .waterfall: waterfall(tree, window: window)
				case .flame: flameGraph(tree, window: window)
				case .list: spanList(tree)
				}
			} else {
				ProgressView().controlSize(.small)
			}
		}
	}

	private func build() {
		let built = TraceTree(trace: trace, showAll: plumbing)
		tree = built
		zoom = 0...1
		// A failed call opens at once: why it failed is what you came for.
		var first = built.allNodes.first { $0.span.failed && $0.span.server != nil }
		// PLUGBOARD_EXPAND=2 opens the first call (for snapshots of a span's detail).
		if first == nil, ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] == "2" {
			first = built.allNodes.first { $0.span.server != nil }
		}
		if let first {
			if opened.isEmpty { opened.insert(first.span.id) }
			if selected == nil { selected = first.span.id }
		}
	}

	// MARK: Header

	private var header: some View {
		let spans = tree?.shown.count ?? trace.spans.count
		let errors = tree?.shown.filter(\.node.span.failed).count ?? trace.spans.filter(\.failed).count
		var parts = [plural(spans, "span")]
		if let tree {
			parts.append(plural(tree.services.count, "service"))
			parts.append("\(tree.depth) deep")
		}
		return HStack(alignment: .firstTextBaseline, spacing: 8) {
			Text("Trace").font(.headline)
			Text(parts.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
			if errors > 0 {
				Button {
					withAnimation(Motion.standard) { errorsOnly.toggle() }
				} label: {
					Label(plural(errors, "error"), systemImage: "xmark.circle.fill")
						.font(.caption.weight(.medium))
						.padding(.horizontal, 7)
						.padding(.vertical, 2)
						.foregroundStyle(errorsOnly ? .white : .red)
						.background(errorsOnly ? Color.red : Color.red.opacity(0.14), in: Capsule())
				}
				.buttonStyle(.plain)
				.help(errorsOnly ? "Show every span" : "Pick out the spans that failed")
			}
			Spacer(minLength: 8)
			Toggle("Plumbing", isOn: $plumbing)
				.toggleStyle(.switch)
				.controlSize(.mini)
				.font(.caption)
				.foregroundStyle(.secondary)
				.help("Also show the agent bridge, the HTTP request, and the MCP request around the run")
			Menu {
				Toggle("Show Critical Path", isOn: $showCritical)
				Divider()
				Button("Copy Trace ID") { copy(trace.traceId) }
				Button("Copy “plug trace show \(trace.traceId.prefix(8))”") { copy("plug trace show \(trace.traceId.prefix(8))") }
			} label: {
				Image(systemName: "ellipsis.circle")
			}
			.menuStyle(.borderlessButton)
			.menuIndicator(.hidden)
			.fixedSize()
		}
	}

	/// The view picker and Find, side by side, or one above the other when narrow.
	private func controls(_ tree: TraceTree) -> some View {
		ViewThatFits(in: .horizontal) {
			HStack(spacing: 8) {
				picker
				Spacer(minLength: 8)
				find(tree)
			}
			VStack(alignment: .leading, spacing: 6) {
				picker
				find(tree)
			}
		}
	}

	private var picker: some View {
		Picker("View", selection: $mode) {
				ForEach(TraceMode.allCases) { mode in
					Label(mode.title, systemImage: mode.icon).tag(mode)
				}
			}
			.pickerStyle(.segmented)
			.labelsHidden()
			.controlSize(.small)
			.fixedSize()
	}

	private func find(_ tree: TraceTree) -> some View {
		HStack(spacing: 8) {
			if !query.isEmpty {
				Text("\(tree.shown.filter { matching($0.node.span) }.count) found").font(.caption).foregroundStyle(.secondary).fixedSize()
			}
			TextField("Find spans", text: $query)
				.textFieldStyle(.roundedBorder)
				.controlSize(.small)
				.frame(maxWidth: 160)
		}
	}

	private func matching(_ span: Trace.Span) -> Bool {
		query.isEmpty || span.name.localizedCaseInsensitiveContains(query) || span.service.localizedCaseInsensitiveContains(query) || span.span_id.hasPrefix(query)
	}

	/// Faded: not what Find, the service picked, or the errors filter is after.
	private func dimmed(_ span: Trace.Span) -> Bool {
		!matching(span) || (highlight.map { span.service != $0 } ?? false) || (errorsOnly && !span.failed)
	}

	// MARK: Waterfall

	@ViewBuilder private func waterfall(_ tree: TraceTree, window: TimeWindow) -> some View {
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
				critical: showCritical ? tree.critical[id] ?? [] : [],
				collapsed: collapsed.contains(id),
				opened: opened.contains(id),
				dimmed: dimmed(node.span),
				toggleChildren: { toggle(id, $collapsed) },
				toggleDetail: { toggle(id, $opened) },
				zoomTo: { zoom(to: node.span, in: tree) }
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
			inspector(node, tree: tree)
				.padding(.leading, min(TraceLayout.indent(line.depth), 120))
				.padding(.vertical, 4)
		}
	}

	private func inspector(_ node: SpanNode, tree: TraceTree) -> some View {
		SpanInspector(node: node, start: tree.start, total: tree.total, critical: tree.critical[node.span.id]?.reduce(0) { $0 + $1.upperBound - $1.lowerBound })
			.id(node.span.id)
	}

	// MARK: Flame graph

	@ViewBuilder private func flameGraph(_ tree: TraceTree, window: TimeWindow) -> some View {
		VStack(alignment: .leading, spacing: 8) {
			VStack(alignment: .leading, spacing: 0) {
				Ruler(window: window, track: width, label: nil)
				Divider().padding(.vertical, 4)
				FlameGraph(
					tree: tree,
					window: window,
					width: width,
					selected: selected,
					dimmed: dimmed,
					select: { id in withAnimation(Motion.standard) { selected = selected == id ? nil : id } },
					zoomTo: { zoom(to: $0, in: tree) }
				)
			}
			if let selected, let node = tree.allNodes.first(where: { $0.span.id == selected }) {
				inspector(node, tree: tree)
			} else {
				Text("Click a span to see its details. Drag across the minimap to zoom in.")
					.font(.caption)
					.foregroundStyle(.tertiary)
			}
		}
	}

	// MARK: Span list

	private func spanList(_ tree: TraceTree) -> some View {
		SpanList(
			tree: tree,
			width: width,
			dimmed: dimmed,
			expanded: $expandedGroups,
			selected: $selected,
			inspector: { AnyView(inspector($0, tree: tree)) }
		)
	}

	// MARK: Actions

	private func toggle(_ id: String, _ set: Binding<Set<String>>) {
		withAnimation(Motion.standard) {
			if set.wrappedValue.contains(id) { set.wrappedValue.remove(id) } else { set.wrappedValue.insert(id) }
		}
	}

	/// Zooms the time line in on a span, with a little room either side.
	private func zoom(to span: Trace.Span, in tree: TraceTree) {
		guard span.start_us.isFinite, span.end.isFinite else { return }
		let from = (span.start_us - tree.start) / tree.total
		let to = (span.end - tree.start) / tree.total
		let pad = max((to - from) * 0.05, 0.002)
		let low = min(max(0, from - pad), 0.998)
		withAnimation(Motion.standard) { zoom = low...min(1, max(to + pad, low + 0.002)) }
	}
}

/// The three ways to look at a trace, as Datadog offers them.
enum TraceMode: String, CaseIterable, Identifiable {
	case waterfall, flame, list

	var id: String { rawValue }
	var title: String {
		switch self {
		case .waterfall: "Waterfall"
		case .flame: "Flame Graph"
		case .list: "Span List"
		}
	}

	var icon: String {
		switch self {
		case .waterfall: "chart.bar.doc.horizontal"
		case .flame: "flame"
		case .list: "list.bullet"
		}
	}

	/// The first view: PLUGBOARD_TRACE_VIEW=flame|list picks another (for snapshots).
	static var initial: TraceMode { TraceMode(rawValue: ProcessInfo.processInfo.environment["PLUGBOARD_TRACE_VIEW"] ?? "") ?? .waterfall }
}

/// The stretch of the trace on screen: all of it, or the part zoomed in on.
struct TimeWindow {
	/// Where the trace starts, for times relative to it.
	let origin: Double
	let start: Double
	let length: Double

	init(tree: TraceTree, zoom: ClosedRange<Double>) {
		origin = tree.start
		start = tree.start + tree.total * zoom.lowerBound
		length = max(1, tree.total * (zoom.upperBound - zoom.lowerBound))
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

private func percent(_ share: Double) -> String {
	guard share.isFinite, share > 0 else { return "0%" }
	return share < 0.01 ? "<1%" : "\(Int((share * 100).rounded()))%"
}

// MARK: - Overview

/// Each service's share of the trace's time, as Datadog's "% exec time": the time its spans ran
/// without waiting on spans under them. A click picks out a service's spans.
private struct ServiceBreakdown: View {
	let shares: [ServiceShare]
	let total: Double
	let width: CGFloat
	@Binding var highlight: String?

	var body: some View {
		VStack(alignment: .leading, spacing: 6) {
			HStack(spacing: 1.5) {
				ForEach(shares) { share in
					Rectangle()
						.fill(ServiceColor.of(share.service).opacity(lit(share) ? 1 : 0.25))
						.frame(width: max(2, (width - CGFloat(shares.count - 1) * 1.5) * CGFloat(fraction(share))))
				}
			}
			.frame(width: max(0, width), height: 6, alignment: .leading)
			.clipShape(Capsule())
			.help("Each service's share of the time, not counting time spent waiting on the spans under it")
			FlowLayout(spacing: 12, lineSpacing: 4) {
				ForEach(shares) { share in
					Button {
						withAnimation(Motion.standard) { highlight = highlight == share.service ? nil : share.service }
					} label: {
						HStack(spacing: 4) {
							Circle().fill(ServiceColor.of(share.service)).frame(width: 7, height: 7)
							Text(share.service).foregroundStyle(lit(share) ? .primary : .tertiary)
							Text(percent(fraction(share))).monospacedDigit().foregroundStyle(.secondary)
						}
						.font(.caption)
						.padding(.horizontal, 6)
						.padding(.vertical, 2)
						.background(highlight == share.service ? Color.primary.opacity(0.08) : .clear, in: Capsule())
						.contentShape(Capsule())
					}
					.buttonStyle(.plain)
					.help("\(share.service): \(formatMicroseconds(share.selfTime)) of its own time across \(plural(share.spans, "span"))\(share.errors > 0 ? ", \(plural(share.errors, "error"))" : ""). Click to pick out its spans.")
				}
			}
		}
	}

	private func fraction(_ share: ServiceShare) -> Double { total > 0 ? share.selfTime / total : 0 }
	private func lit(_ share: ServiceShare) -> Bool { highlight == nil || highlight == share.service }
}

/// The whole trace in small, as Jaeger shows it above the spans. Drag across it to zoom in;
/// double-click to see all of it again.
private struct Minimap: View {
	let tree: TraceTree
	@Binding var zoom: ClosedRange<Double>
	@State private var dragging: ClosedRange<Double>?
	@State private var width: CGFloat = 1

	private var zoomed: Bool { zoom != 0...1 }

	var body: some View {
		VStack(alignment: .leading, spacing: 4) {
			HStack(spacing: 6) {
				if zoomed {
					let window = TimeWindow(tree: tree, zoom: zoom)
					Text("Showing +\(formatMicroseconds(window.start - window.origin)) to +\(formatMicroseconds(window.start - window.origin + window.length)) of \(formatMicroseconds(tree.total))")
					Spacer()
					Button("Reset Zoom") { withAnimation(Motion.standard) { zoom = 0...1 } }
						.buttonStyle(.link)
				} else {
					Text("Drag across to zoom in")
					Spacer()
				}
			}
			.font(.caption2)
			.foregroundStyle(.tertiary)
			Canvas { context, size in draw(in: &context, size: size) }
				.frame(height: 34)
				.background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 4))
				.clipShape(RoundedRectangle(cornerRadius: 4))
				.onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = max(1, $0) }
				.contentShape(Rectangle())
				.gesture(
					DragGesture(minimumDistance: 2)
						.onChanged { drag in
							let a = min(max(0, drag.startLocation.x / width), 1)
							let b = min(max(0, drag.location.x / width), 1)
							dragging = min(a, b)...max(a, b)
						}
						.onEnded { _ in
							if let dragging, dragging.upperBound - dragging.lowerBound > 0.003 {
								withAnimation(Motion.standard) { zoom = dragging }
							}
							dragging = nil
						}
				)
				.onTapGesture(count: 2) { withAnimation(Motion.standard) { zoom = 0...1 } }
		}
	}

	private func draw(in context: inout GraphicsContext, size: CGSize) {
		let full = TimeWindow(tree: tree, zoom: 0...1)
		let entries = tree.shown
		// A trace of thousands of spans draws a sample: one row each is under a pixel by then.
		let step = max(1, entries.count / 1_500)
		let rows = (entries.count + step - 1) / step
		let row = min(5, max(0.6, (size.height - 6) / CGFloat(max(1, rows))))
		for (index, entry) in stride(from: 0, to: entries.count, by: step).enumerated() {
			let span = entries[entry].node.span
			guard let place = full.place(span.start_us, span.end, in: size.width) else { continue }
			let rect = CGRect(x: place.x, y: 3 + CGFloat(index) * row, width: place.width, height: max(0.5, row > 2 ? row - 1 : row))
			context.fill(Path(rect), with: .color(span.failed ? .red : ServiceColor.of(span.service)))
		}
		let window = dragging ?? zoom
		guard dragging != nil || zoomed else { return }
		let low = CGFloat(window.lowerBound) * size.width
		let high = CGFloat(window.upperBound) * size.width
		context.fill(Path(CGRect(x: 0, y: 0, width: low, height: size.height)), with: .color(.black.opacity(0.28)))
		context.fill(Path(CGRect(x: high, y: 0, width: size.width - high, height: size.height)), with: .color(.black.opacity(0.28)))
		context.stroke(Path(CGRect(x: low, y: 0.5, width: max(1, high - low), height: size.height - 1)), with: .color(.accentColor), lineWidth: 1)
	}
}

/// Times across the top of the time line, at its quarters, from the trace's start.
private struct Ruler: View {
	let window: TimeWindow
	let track: CGFloat
	/// The name column's width, when there is one.
	let label: CGFloat?

	var body: some View {
		HStack(spacing: 0) {
			if let label {
				Text("Span").frame(width: label, alignment: .leading)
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

// MARK: - Waterfall

private struct SpanRow: View {
	@Environment(Store.self) private var store
	let node: SpanNode
	let depth: Int
	let window: TimeWindow
	let total: Double
	let layout: TraceLayout
	/// Its stretches on the critical path, drawn on its bar.
	let critical: [ClosedRange<Double>]
	let collapsed: Bool
	let opened: Bool
	let dimmed: Bool
	let toggleChildren: () -> Void
	let toggleDetail: () -> Void
	let zoomTo: () -> Void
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
		.opacity(dimmed ? 0.3 : 1)
		.contentShape(Rectangle())
		.onTapGesture(perform: toggleDetail)
		.onHover { hovering = $0 }
		.help(spanSummary(span, total: total))
		.contextMenu {
			Button(opened ? "Close Details" : "Show Details", action: toggleDetail)
			if node.childCount > 0 { Button(collapsed ? "Expand" : "Collapse", action: toggleChildren) }
			Button("Zoom to Span", action: zoomTo)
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

	/// The span's bar at its place on the time line, the critical path along it, its events as ticks,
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
				ForEach(Array(critical.enumerated()), id: \.offset) { _, stretch in
					if let part = window.place(stretch.lowerBound, stretch.upperBound, in: track) {
						Rectangle()
							.fill(Color.black.opacity(0.55))
							.frame(width: part.width, height: 3)
							.offset(x: part.x)
					}
				}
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
	let time = span.open ? "still running" : "\(formatMicroseconds(span.duration_us ?? 0)), \(percent((span.duration_us ?? 0) / total)) of the trace"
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

// MARK: - Flame graph

/// Spans stacked by depth on the time line, as Datadog's flame graph draws them: a span's children
/// sit under it, as wide as they ran. A click opens a span.
private struct FlameGraph: View {
	let tree: TraceTree
	let window: TimeWindow
	let width: CGFloat
	let selected: String?
	let dimmed: (Trace.Span) -> Bool
	let select: (String) -> Void
	let zoomTo: (Trace.Span) -> Void

	/// Past these, the rest is left out: a flame graph thousands deep or wide is no use to read.
	static let rowLimit = 40
	static let spanLimit = 3_000

	var body: some View {
		let rows = rows
		VStack(alignment: .leading, spacing: 2) {
			ForEach(rows.indices, id: \.self) { depth in
				ZStack(alignment: .topLeading) {
					ForEach(rows[depth], id: \.span.id) { node in
						bar(node)
					}
				}
				.frame(width: max(0, width), height: 20, alignment: .topLeading)
				.clipped()
			}
			if tree.depth > Self.rowLimit || tree.shown.count > Self.spanLimit {
				Text("Spans deeper than \(Self.rowLimit) levels, or past the first \(Self.spanLimit.formatted()), aren’t drawn. The waterfall shows them all.")
					.font(.caption)
					.foregroundStyle(.tertiary)
			}
		}
	}

	private var rows: [[SpanNode]] {
		var rows: [[SpanNode]] = []
		for entry in tree.shown.prefix(Self.spanLimit) where entry.depth < Self.rowLimit {
			while rows.count <= entry.depth { rows.append([]) }
			rows[entry.depth].append(entry.node)
		}
		return rows
	}

	@ViewBuilder private func bar(_ node: SpanNode) -> some View {
		let span = node.span
		if let place = window.place(span.start_us, span.end, in: width) {
			let isSelected = selected == span.id
			let faded = dimmed(span)
			RoundedRectangle(cornerRadius: 3)
				.fill((span.failed ? Color.red : ServiceColor.of(span.service)).opacity(faded ? 0.18 : isSelected ? 1 : 0.78))
				.overlay(alignment: .leading) {
					if place.width >= 32 {
						HStack(spacing: 4) {
							Text(span.operation).fontWeight(.medium)
							if place.width >= 110 {
								Text(span.open ? "…" : formatMicroseconds(span.duration_us ?? 0)).opacity(0.75)
							}
						}
						.font(.caption2)
						.foregroundStyle(.white)
						.lineLimit(1)
						.padding(.horizontal, 5)
						.opacity(faded ? 0.5 : 1)
					}
				}
				.overlay {
					if isSelected { RoundedRectangle(cornerRadius: 3).strokeBorder(Color.primary, lineWidth: 1.5) }
				}
				.frame(width: place.width, height: 20)
				.clipped()
				.contentShape(Rectangle())
				.onTapGesture { select(span.id) }
				.help(spanSummary(span, total: tree.total))
				.contextMenu {
					Button("Zoom to Span") { zoomTo(span) }
					Divider()
					Button("Copy Span ID") { copy(span.span_id) }
					Button("Copy Name") { copy(span.name) }
				}
				.offset(x: place.x)
		}
	}
}

// MARK: - Span list

/// The spans grouped by service and operation, as Datadog's span list: how many, how long on
/// average and in all, and each group's share of the time. A group opens to its spans; a span opens
/// to its details.
private struct SpanList: View {
	let tree: TraceTree
	let width: CGFloat
	let dimmed: (Trace.Span) -> Bool
	@Binding var expanded: Set<String>
	@Binding var selected: String?
	let inspector: (SpanNode) -> AnyView

	private var wide: Bool { width >= 520 }
	/// Past this, a group's spans are left out (its numbers still count them all).
	private static let spanLimit = 100

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			HStack(spacing: 8) {
				Text("Operation").frame(maxWidth: .infinity, alignment: .leading)
				Text("Spans").frame(width: 44, alignment: .trailing)
				Text("Avg").frame(width: 56, alignment: .trailing)
				if wide { Text("Total").frame(width: 56, alignment: .trailing) }
				Text("Exec time").frame(width: 110, alignment: .trailing)
			}
			.font(.caption2)
			.foregroundStyle(.secondary)
			.padding(.bottom, 4)
			Divider()
			LazyVStack(alignment: .leading, spacing: 0) {
				ForEach(tree.groups) { group in
					row(group)
					if expanded.contains(group.id) {
						ForEach(group.nodes.prefix(Self.spanLimit), id: \.span.id) { node in
							instance(node)
						}
						if group.nodes.count > Self.spanLimit {
							Text("\((group.nodes.count - Self.spanLimit).formatted()) more not listed")
								.font(.caption)
								.foregroundStyle(.tertiary)
								.padding(.leading, 34)
								.padding(.vertical, 3)
						}
					}
					Divider().opacity(0.5)
				}
			}
		}
	}

	private func row(_ group: SpanGroup) -> some View {
		let share = tree.selfTotal > 0 ? group.selfTime / tree.selfTotal : 0
		let open = expanded.contains(group.id)
		return HStack(spacing: 8) {
			HStack(spacing: 6) {
				Image(systemName: "chevron.right")
					.font(.caption2.weight(.semibold))
					.foregroundStyle(.secondary)
					.rotationEffect(.degrees(open ? 90 : 0))
					.frame(width: 12)
				RoundedRectangle(cornerRadius: 1.5).fill(ServiceColor.of(group.service)).frame(width: 3, height: 16)
				if let node = group.nodes.first { SpanIcon(span: node.span) }
				Text(group.operation).lineLimit(1).truncationMode(.middle)
				Text(group.service).foregroundStyle(.tertiary).lineLimit(1)
				if group.errors > 0 {
					Text("\(group.errors.formatted()) failed").font(.caption).foregroundStyle(.red).fixedSize()
				}
			}
			.frame(maxWidth: .infinity, alignment: .leading)
			Text(group.nodes.count.formatted()).frame(width: 44, alignment: .trailing)
			Text(formatMicroseconds(group.average)).frame(width: 56, alignment: .trailing).foregroundStyle(durationColor(group.average))
			if wide { Text(formatMicroseconds(group.totalTime)).frame(width: 56, alignment: .trailing).foregroundStyle(.secondary) }
			HStack(spacing: 6) {
				ZStack(alignment: .leading) {
					Capsule().fill(Color.primary.opacity(0.08))
					Capsule().fill(ServiceColor.of(group.service)).frame(width: max(2, 62 * CGFloat(share)))
				}
				.frame(width: 62, height: 5)
				Text(percent(share)).frame(width: 40, alignment: .trailing)
			}
			.frame(width: 110, alignment: .trailing)
		}
		.font(.callout.monospacedDigit())
		.padding(.vertical, 5)
		.opacity(group.nodes.allSatisfy { dimmed($0.span) } ? 0.3 : 1)
		.contentShape(Rectangle())
		.onTapGesture {
			withAnimation(Motion.standard) {
				if open { expanded.remove(group.id) } else { expanded.insert(group.id) }
			}
		}
		.help("\(group.service) · \(group.operation): \(formatMicroseconds(group.selfTime)) of its own time")
	}

	@ViewBuilder private func instance(_ node: SpanNode) -> some View {
		let span = node.span
		let isSelected = selected == span.id
		let full = TimeWindow(tree: tree, zoom: 0...1)
		HStack(spacing: 8) {
			Text("+\(formatMicroseconds(max(0, span.start_us - tree.start)))")
				.foregroundStyle(.secondary)
				.frame(width: 64, alignment: .leading)
			Image(systemName: span.failed ? "xmark.circle.fill" : span.open ? "clock" : "checkmark.circle")
				.foregroundStyle(span.failed ? .red : span.open ? .orange : .secondary)
			Text(span.open ? "…" : formatMicroseconds(span.duration_us ?? 0))
				.foregroundStyle(durationColor(span.duration_us ?? 0))
				.frame(width: 56, alignment: .leading)
			ZStack(alignment: .leading) {
				Rectangle().fill(Color.primary.opacity(0.06))
				if let place = full.place(span.start_us, span.end, in: 120) {
					RoundedRectangle(cornerRadius: 1.5).fill(span.failed ? Color.red : ServiceColor.of(span.service)).frame(width: place.width).offset(x: place.x)
				}
			}
			.frame(width: 120, height: 6)
			.clipped()
			if span.failed {
				Text(span.status_message ?? span.error_type ?? "Failed").foregroundStyle(.red).lineLimit(1)
			}
			Spacer(minLength: 0)
		}
		.font(.caption.monospacedDigit())
		.padding(.leading, 34)
		.padding(.vertical, 3)
		.background(isSelected ? Color.accentColor.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 5))
		.opacity(dimmed(span) ? 0.3 : 1)
		.contentShape(Rectangle())
		.onTapGesture { withAnimation(Motion.standard) { selected = isSelected ? nil : span.id } }
		if isSelected {
			inspector(node).padding(.leading, 34).padding(.vertical, 4)
		}
	}
}

// MARK: - A span opened up

/// A span opened up, in tabs as Datadog's span panel: what it is, when, why it failed, and what went
/// in and came out; then every attribute; then its events.
struct SpanInspector: View {
	let node: SpanNode
	/// Where the trace starts and how long it runs, for times relative to it.
	let start: Double
	let total: Double
	/// Its own time on the critical path, when it is on it.
	let critical: Double?
	@State private var tab = Tab.overview

	private enum Tab: Hashable { case overview, attributes, events }

	private var span: Trace.Span { node.span }
	/// Shown on the overview, or elsewhere on the page (the script).
	private static let shownElsewhere: Set<String> = ["gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "plugboard.codemode.code"]
	private var keys: [String] { (span.attributes?.objectKeys ?? []).filter { !Self.shownElsewhere.contains($0) } }

	var body: some View {
		let keys = keys
		let events = node.events
		VStack(alignment: .leading, spacing: 10) {
			HStack(alignment: .firstTextBaseline, spacing: 8) {
				Text(span.name).font(.callout.weight(.semibold)).lineLimit(2).textSelection(.enabled)
				// OpenTelemetry leaves a span that went fine "unset"; a finished span that did not fail is OK.
				let status: (String, Color) = span.failed ? ("Error", .red) : span.open ? ("Running", .orange) : ("OK", .green)
				Text(status.0)
					.font(.caption2.weight(.semibold))
					.padding(.horizontal, 6)
					.padding(.vertical, 1)
					.foregroundStyle(status.1)
					.background(status.1.opacity(0.14), in: Capsule())
				Spacer()
			}
			if !keys.isEmpty || !events.isEmpty {
				Picker("Section", selection: $tab) {
					Text("Overview").tag(Tab.overview)
					if !keys.isEmpty { Text("Attributes \(keys.count)").tag(Tab.attributes) }
					if !events.isEmpty { Text("Events \(events.count)").tag(Tab.events) }
				}
				.pickerStyle(.segmented)
				.labelsHidden()
				.controlSize(.small)
				.fixedSize()
			}
			switch tab {
			case .overview: overview
			case .attributes: attributes(keys)
			case .events: self.events(events)
			}
		}
		.padding(12)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
		.overlay(alignment: .leading) {
			// The span's service color down the side, tying the detail to its bar.
			UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 8).fill(ServiceColor.of(span.service)).frame(width: 3)
		}
	}

	@ViewBuilder private var overview: some View {
		let duration = span.duration_us ?? 0
		Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 3) {
			field("Service", span.service)
			field("Kind", span.kindName)
			field("Start", "+\(formatMicroseconds(max(0, span.start_us - start)))")
			field("Duration", span.open ? "still running" : "\(formatMicroseconds(duration)) · \(percent(duration / total)) of the trace")
			if node.childCount > 0 { field("Self time", formatMicroseconds(node.selfTime)) }
			if let critical, critical > 0 { field("Critical path", "\(formatMicroseconds(critical)) of its own") }
			field("Span ID", span.span_id, mono: true)
			if let parent = span.parent_span_id { field("Parent ID", parent, mono: true) }
		}
		if span.failed {
			Label(shortened(span.status_message ?? span.error_type ?? "Failed", to: 2_000), systemImage: "xmark.octagon.fill")
				.font(.callout)
				.foregroundStyle(.red)
				.textSelection(.enabled)
				.padding(8)
				.frame(maxWidth: .infinity, alignment: .leading)
				.background(.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
		}
		if let arguments = span.attributes?["gen_ai.tool.call.arguments"]?.string {
			Text("Arguments").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
			CodeBlock(text: PrettyJSON.format(arguments), maxHeight: 160)
		}
		if let result = span.attributes?["gen_ai.tool.call.result"]?.string {
			Text("Result").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
			CodeBlock(text: PrettyJSON.readable(result), maxHeight: 220)
		}
	}

	private func attributes(_ keys: [String]) -> some View {
		Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 3) {
			ForEach(keys, id: \.self) { key in
				GridRow {
					Text(key).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle).frame(maxWidth: 260, alignment: .leading)
					Text(shortened(span.attributes?[key]?.string ?? "…", to: 500)).lineLimit(4).textSelection(.enabled)
				}
				.font(.caption.monospaced())
			}
		}
	}

	private func events(_ events: [Trace.Event]) -> some View {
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

	private func field(_ name: String, _ value: String, mono: Bool = false) -> some View {
		GridRow {
			Text(name).foregroundStyle(.secondary)
			Text(value).font(mono ? .caption.monospaced() : .caption).textSelection(.enabled).lineLimit(1)
		}
		.font(.caption)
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
