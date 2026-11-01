import SwiftUI

/// A run's trace the way OpenTelemetry viewers (Jaeger, Tempo) show one: spans as a tree on the
/// left, their bars on one time axis on the right, colored by service, with events as ticks on the
/// bars. A click opens a span in place: its timing, status, attributes, and events. The plumbing
/// (the agent bridge, the HTTP and MCP requests) stays hidden until asked for.
struct TraceView: View {
	let trace: Trace
	@State private var plumbing = false
	@State private var tree: TraceTree?
	@State private var collapsed: Set<String> = []
	@State private var opened: Set<String> = []
	@State private var query = ""
	@State private var width: CGFloat = 0

	var body: some View {
		VStack(alignment: .leading, spacing: 8) {
			header
			if let tree {
				let layout = TraceLayout(width: width)
				let lines = tree.lines(collapsed: collapsed, opened: opened)
				Ruler(total: tree.total, layout: layout)
				Divider()
				LazyVStack(alignment: .leading, spacing: 0) {
					ForEach(lines) { line in
						self.line(line, tree: tree, layout: layout)
					}
				}
			} else {
				ProgressView().controlSize(.small)
			}
		}
		.onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
		.padding(12)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 10))
		.task(id: plumbing) {
			let built = TraceTree(trace: trace, showAll: plumbing)
			tree = built
			// A failed call opens at once: why it failed is what you came for.
			if opened.isEmpty, let failed = built.allNodes.first(where: { $0.span.failed && $0.span.server != nil }) {
				opened.insert(failed.span.id)
			}
			// PLUGBOARD_EXPAND=2 opens the first call (for snapshots of a span's detail).
			if ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] == "2", let call = built.allNodes.first(where: { $0.span.server != nil }) {
				opened.insert(call.span.id)
			}
		}
	}

	// MARK: Header

	/// The services in the trace, in the order they first appear.
	private var services: [String] {
		var seen = Set<String>()
		return trace.spans.sorted { $0.start_us < $1.start_us }.map(\.service).filter { seen.insert($0).inserted }
	}

	private var header: some View {
		let errors = trace.spans.filter(\.failed).count
		let parts = [plural(trace.spans.count, "span"), plural(services.count, "service")] + (errors > 0 ? [plural(errors, "error")] : [])
		return VStack(alignment: .leading, spacing: 8) {
			HStack(alignment: .firstTextBaseline, spacing: 8) {
				Text("Trace").font(.headline)
				Text(parts.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
				Spacer(minLength: 8)
				Toggle("Plumbing", isOn: $plumbing)
					.toggleStyle(.switch)
					.controlSize(.mini)
					.font(.caption)
					.foregroundStyle(.secondary)
					.help("Also show the agent bridge, the HTTP request, and the MCP request around the run")
				Menu {
					Button("Copy Trace ID") { copy(trace.traceId) }
					Button("Copy “plug trace show \(trace.traceId.prefix(8))”") { copy("plug trace show \(trace.traceId.prefix(8))") }
				} label: {
					Image(systemName: "ellipsis.circle")
				}
				.menuStyle(.borderlessButton)
				.menuIndicator(.hidden)
				.fixedSize()
			}
			HStack(spacing: 10) {
				ForEach(services, id: \.self) { service in
					HStack(spacing: 4) {
						Circle().fill(ServiceColor.of(service)).frame(width: 7, height: 7)
						Text(service).lineLimit(1)
					}
					.font(.caption)
					.foregroundStyle(.secondary)
					.fixedSize()
				}
				Spacer(minLength: 8)
				TextField("Find spans", text: $query)
					.textFieldStyle(.roundedBorder)
					.controlSize(.small)
					.frame(maxWidth: 160)
				if !query.isEmpty {
					Text("\(matches) found").font(.caption).foregroundStyle(.secondary).fixedSize()
				}
			}
		}
	}

	// MARK: Lines

	private var matches: Int { trace.spans.filter(matching).count }

	private func matching(_ span: Trace.Span) -> Bool {
		query.isEmpty || span.name.localizedCaseInsensitiveContains(query) || span.service.localizedCaseInsensitiveContains(query) || span.span_id.hasPrefix(query)
	}

	@ViewBuilder private func line(_ line: TraceLine, tree: TraceTree, layout: TraceLayout) -> some View {
		switch line.content {
		case let .span(node):
			let id = node.span.id
			SpanRow(
				node: node,
				depth: line.depth,
				start: tree.start,
				total: tree.total,
				layout: layout,
				collapsed: collapsed.contains(id),
				opened: opened.contains(id),
				dimmed: !query.isEmpty && !matching(node.span),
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

/// Times across the top, at the quarters of the time line.
private struct Ruler: View {
	let total: Double
	let layout: TraceLayout

	var body: some View {
		HStack(spacing: 0) {
			if !layout.stacked {
				Text("Span").frame(width: layout.label + 8, alignment: .leading)
			}
			HStack(spacing: 0) {
				let marks = layout.track > 280 ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.5, 1]
				ForEach(Array(marks.enumerated()), id: \.offset) { index, mark in
					if index > 0 { Spacer(minLength: 4) }
					Text(mark == 0 ? "0" : formatMicroseconds(total * mark)).fixedSize()
				}
			}
			.frame(width: layout.track)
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

// MARK: - A span

private struct SpanRow: View {
	@Environment(Store.self) private var store
	let node: SpanNode
	let depth: Int
	let start: Double
	let total: Double
	let layout: TraceLayout
	let collapsed: Bool
	let opened: Bool
	let dimmed: Bool
	let toggleChildren: () -> Void
	let toggleDetail: () -> Void
	@State private var hovering = false

	private var span: Trace.Span { node.span }

	var body: some View {
		Group {
			if layout.stacked {
				VStack(alignment: .leading, spacing: 3) {
					name.frame(maxWidth: .infinity, alignment: .leading)
					bar.padding(.leading, TraceLayout.indent(depth) + 18)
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
		.opacity(dimmed ? 0.35 : 1)
		.contentShape(Rectangle())
		.onTapGesture(perform: toggleDetail)
		.onHover { hovering = $0 }
		.help(span.failed ? (span.status_message ?? "Failed") : "\(span.service): \(span.name)")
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
			icon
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

	@ViewBuilder private var icon: some View {
		if let server = span.server {
			ServerIcon(name: server, kind: store.server(named: server)?.kind ?? "http", size: 14)
		} else {
			Image(systemName: span.name == "codemode execute" ? "curlybraces" : span.role == "mcp" ? "arrow.left.arrow.right" : span.kind == 1 ? "arrow.down.circle" : "circle.dotted")
				.font(.caption)
				.foregroundStyle(.secondary)
				.frame(width: 14, height: 14)
		}
	}

	/// The span's bar at its place on the time line, its events as ticks, and its duration beside
	/// it (or inside, when there is no room on either side).
	private var bar: some View {
		let track = layout.track
		let from = min(max(0, (span.start_us - start) / total), 0.995)
		let length = min(max(0, (span.duration_us ?? 0) / total), 1 - from)
		let x = track * from
		let width = max(2, track * length)
		let label: CGFloat = 52
		let duration = span.open ? "…" : formatMicroseconds(span.duration_us ?? 0)
		let color = span.failed ? Color.red : span.open ? Color.orange.opacity(0.5) : ServiceColor.of(span.service)
		return ZStack(alignment: .leading) {
			GridLines().stroke(Color.primary.opacity(0.07), lineWidth: 1)
			RoundedRectangle(cornerRadius: 2)
				.fill(color)
				.frame(width: width, height: layout.stacked ? 8 : 10)
				.offset(x: x)
			ForEach(Array(node.events.enumerated()), id: \.offset) { _, event in
				let at = min(max(0, (event.time_us - start) / total), 1)
				Rectangle()
					.fill(eventColor(event))
					.frame(width: 1.5, height: 14)
					.offset(x: track * at)
			}
			if !layout.stacked {
				Group {
					if x + width + 4 + label <= track {
						Text(duration).frame(width: label, alignment: .leading).offset(x: x + width + 4)
					} else if x >= label + 4 {
						Text(duration).frame(width: label, alignment: .trailing).offset(x: x - label - 4)
					} else {
						Text(duration).foregroundStyle(.white).frame(width: label, alignment: .trailing).offset(x: x + width - label - 4)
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

/// A span opened up, as trace viewers show one: what it is and when, why it failed, what went in
/// and came out, then every attribute and event.
private struct SpanInspector: View {
	let node: SpanNode
	/// Where the time line starts, for times relative to it.
	let start: Double

	private var span: Trace.Span { node.span }
	/// Shown on their own above the table, or elsewhere on the page (the script).
	private static let shownElsewhere: Set<String> = ["gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "plugboard.codemode.code"]

	var body: some View {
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
			Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 3) {
				field("Service", span.service)
				field("Kind", span.kindName)
				field("Start", "+\(formatMicroseconds(max(0, span.start_us - start)))")
				field("Duration", span.open ? "still running" : formatMicroseconds(span.duration_us ?? 0))
				if node.childCount > 0 { field("Self time", formatMicroseconds(node.selfTime)) }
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
			let keys = (span.attributes?.objectKeys ?? []).filter { !Self.shownElsewhere.contains($0) }
			if !keys.isEmpty {
				Collapsible("Attributes", detail: keys.count.formatted(), open: !span.failed) {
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
			}
			let events = node.events
			if !events.isEmpty {
				Collapsible("Events", detail: events.count.formatted(), open: true) {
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
		.padding(12)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
		.overlay(alignment: .leading) {
			// The span's service color down the side, tying the detail to its bar.
			UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 8).fill(ServiceColor.of(span.service)).frame(width: 3)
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
