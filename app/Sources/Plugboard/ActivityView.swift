import SwiftUI

/// Recent runs, each opening in steps: what happened, then which tools it called, then each call's
/// arguments, result, and timing. The same story `plug trace show` tells in the terminal.
///
/// A lazy stack in a scroll view, not a List: a run opens in place and only the rows under it move
/// down, where a List re-lays out the whole table and the page jumps. A new run shows at the top
/// when you are there, and leaves the rows alone when you have scrolled down to read.
struct ActivityView: View {
	@Environment(Store.self) private var store
	/// The runs that are open.
	@State private var opened: Set<String> = []
	/// The run at the top of the view.
	@State private var top: String?

	var body: some View {
		Group {
			if store.activity.isEmpty {
				ContentUnavailableView("Nothing has run yet", systemImage: "waveform.path.ecg")
			} else {
				ScrollView {
					LazyVStack(alignment: .leading, spacing: 0) {
						ForEach(store.activity, id: \.id) { run in
							VStack(spacing: 0) {
								RunRow(run: run, expanded: opened.contains(run.id)) { toggle(run.id) }
								Divider()
							}
						}
					}
					.scrollTargetLayout()
					.padding(.horizontal, 20)
				}
				.scrollPosition(id: $top, anchor: .top)
				.blurUnderToolbar()
				.background(Color(nsColor: .controlBackgroundColor))
				.onChange(of: store.activity.first?.id) { old, new in
					if top == nil || top == old { top = new }
				}
				.task(id: store.focusedRun) {
					// A link to a run opens it at the top, at once.
					guard let run = store.focusedRun else { return }
					opened.insert(run)
					top = run
					store.focusedRun = nil
				}
				.onAppear {
					// PLUGBOARD_EXPAND opens the first run (for snapshots of the detail).
					if ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] != nil, let first = store.activity.first { opened.insert(first.id) }
				}
			}
		}
		.navigationTitle("Activity")
	}

	private func toggle(_ id: String) {
		withAnimation(Motion.standard) {
			if opened.contains(id) { opened.remove(id) } else { opened.insert(id) }
		}
	}
}

struct RunRow: View {
	@Environment(Store.self) private var store
	let run: Execution
	let expanded: Bool
	let toggle: () -> Void

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			Button(action: toggle) {
				header.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			if expanded {
				RunDetail(run: run).padding(.leading, 30).transition(.opacity)
			}
		}
		.padding(.vertical, 10)
		// The steps load while the pointer rests on the run, so they are there when it opens.
		.onHover { inside in
			if inside, let trace = run.traceId { Task { await store.loadTrace(trace) } }
		}
		.contextMenu {
			Button("Copy Link") { copy(Route.activity(run.id).url.absoluteString) }
			if let trace = run.traceId { Button("Copy “plug trace show \(trace.prefix(8))”") { copy("plug trace show \(trace.prefix(8))") } }
			Button("Copy Script") { copy(run.code) }
		}
	}

	private var statusIcon: (String, Color) {
		if !run.ok { return ("xmark.octagon.fill", .red) }
		if run.failedCalls > 0 { return ("exclamationmark.triangle.fill", .orange) }
		return ("checkmark.circle.fill", .green)
	}

	/// The run's first four tools as chips, as many as fit the row whole, then a count of the rest.
	private var chips: some View {
		let groups = Array(run.callGroups.prefix(4))
		return ChipRow(chips: groups.count) {
			ForEach(groups, id: \.tool) { group in
				ToolChip(tool: group.tool, count: group.count, failed: group.failed)
			}
			// One label for each number of chips that may fit, from none to all; the row shows one.
			ForEach(0...groups.count, id: \.self) { shown in
				let rest = run.callGroups.count - shown
				Text(rest > 0 ? "+\(rest.formatted()) more" : "").font(.caption).foregroundStyle(.secondary).fixedSize()
			}
		}
	}

	private var header: some View {
		HStack(alignment: .top, spacing: 10) {
			Image(systemName: "chevron.right")
				.font(.caption.weight(.semibold))
				.foregroundStyle(.tertiary)
				.rotationEffect(.degrees(expanded ? 90 : 0))
				.frame(width: 10)
				.padding(.top, 4)
			Image(systemName: statusIcon.0).foregroundStyle(statusIcon.1).font(.title3)
			VStack(alignment: .leading, spacing: 5) {
				Text(Highlight.attributed(run.summary, as: .javascript)).font(.system(.body, design: .monospaced)).lineLimit(1)
				HStack(spacing: 6) {
					Chip(text: run.client, symbol: "sparkles", color: .purple)
					Text(run.date, format: .relative(presentation: .named)).font(.caption).foregroundStyle(.secondary)
					Text("·").foregroundStyle(.tertiary)
					Text(plural(run.calls.count, "call")).font(.caption).foregroundStyle(.secondary)
					if run.failedCalls > 0 { Text("\(run.failedCalls) failed").font(.caption.weight(.medium)).foregroundStyle(.red) }
				}
				if !run.calls.isEmpty {
					chips
				}
			}
			Spacer()
			Text(formatMicroseconds(run.durationMs * 1000))
				.font(.callout.monospacedDigit())
				.foregroundStyle(durationColor(run.durationMs * 1000))
		}
	}
}

/// One tool in a run's summary: its server's icon, its name, how often, and how often it failed.
/// Chips in a row, as many as fit whole, then the label that counts the rest. One pass: each chip
/// is measured once, where trying each count with ViewThatFits built every chip several times.
/// Subviews: `chips` chips, then `chips + 1` labels, one for each number of chips shown (0 to all).
struct ChipRow: Layout {
	let chips: Int
	var spacing: CGFloat = 6

	func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
		let (shown, width) = fit(proposal.width ?? .infinity, subviews)
		let height = subviews.prefix(shown).map { $0.sizeThatFits(.unspecified).height }.max() ?? label(shown, subviews)?.sizeThatFits(.unspecified).height ?? 0
		return CGSize(width: width, height: height)
	}

	func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
		let (shown, _) = fit(bounds.width, subviews)
		var x = bounds.minX
		for (index, subview) in subviews.enumerated() {
			let size = subview.sizeThatFits(.unspecified)
			let visible = index < shown || subview == label(shown, subviews)
			if visible {
				subview.place(at: CGPoint(x: x, y: bounds.midY), anchor: .leading, proposal: ProposedViewSize(size))
				x += size.width + spacing
			} else {
				// Left out: placed far away, out of sight.
				subview.place(at: CGPoint(x: -100_000, y: bounds.midY), anchor: .leading, proposal: ProposedViewSize(size))
			}
		}
	}

	private func label(_ shown: Int, _ subviews: Subviews) -> LayoutSubview? {
		let index = chips + shown
		return subviews.indices.contains(index) ? subviews[index] : nil
	}

	/// The most chips that fit whole together with their label, and the width they take.
	private func fit(_ available: CGFloat, _ subviews: Subviews) -> (Int, CGFloat) {
		let widths = subviews.prefix(chips).map { $0.sizeThatFits(.unspecified).width }
		for shown in stride(from: chips, through: 0, by: -1) {
			let labelWidth = label(shown, subviews)?.sizeThatFits(.unspecified).width ?? 0
			let parts = widths.prefix(shown) + (labelWidth > 0 ? [labelWidth] : [])
			let width = parts.reduce(0, +) + spacing * CGFloat(max(0, parts.count - 1))
			if width <= available || shown == 0 { return (shown, width) }
		}
		return (0, 0)
	}
}

/// One tool in a run's summary: its server's icon, its name, how often, and how often it failed.
/// Whole or not at all: a long name is cut to 32 characters, and the chip never squeezes.
struct ToolChip: View {
	@Environment(Store.self) private var store
	let tool: String
	let count: Int
	let failed: Int

	private var server: Server? { store.server(forTool: tool) }

	var body: some View {
		let name = server.map { String(tool.dropFirst($0.toolPrefix.count)) } ?? tool
		HStack(spacing: 5) {
			ServerIcon(name: server?.name ?? String(tool.prefix(while: { $0 != "_" })), kind: server?.kind ?? "http", size: 14)
			Text(name.count > 32 ? "\(name.prefix(31))…" : name).lineLimit(1)
			if count > 1 { Text("×\(count.formatted())").foregroundStyle(.secondary) }
			if failed > 0 { Image(systemName: "xmark.circle.fill").foregroundStyle(.red) }
		}
		.font(.caption)
		.padding(.horizontal, 7)
		.padding(.vertical, 3)
		.background(.quaternary.opacity(0.6), in: Capsule())
		.fixedSize()
	}
}

struct RunDetail: View {
	@Environment(Store.self) private var store
	let run: Execution
	@State private var showAll = false

	var body: some View {
		VStack(alignment: .leading, spacing: 12) {
			if let error = run.error {
				Label(shortened(error, to: 2_000), systemImage: "xmark.octagon.fill")
					.font(.callout)
					.foregroundStyle(.red)
					.textSelection(.enabled)
					.padding(10)
					.frame(maxWidth: .infinity, alignment: .leading)
					.background(.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
			}
			// PLUGBOARD_EXPAND=3 opens the script and output too (for snapshots of the code).
			let openCode = ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] == "3"
			Collapsible(run.kind == "call" ? "Call" : "Script", detail: run.kind == "call" ? nil : plural(run.lines, "line"), open: openCode) {
				CodeBlock(text: run.kind == "call" ? PrettyJSON.call(run.code) : run.code, language: .javascript)
			}
			if let output = run.outputPreview, !output.isEmpty {
				Collapsible("Output", detail: plural(output.count, "character"), open: openCode) {
					CodeBlock(text: PrettyJSON.readable(output))
				}
			}
			if let traceId = run.traceId {
				HStack {
					Text("Steps").font(.headline).help("Click a step for its arguments and result.")
					Spacer()
					Toggle("All spans", isOn: $showAll).toggleStyle(.switch).controlSize(.mini).font(.caption).foregroundStyle(.secondary)
						.help("Also show the agent bridge, the HTTP request, and the MCP request around the script")
				}
				if let trace = store.traces[traceId] {
					TraceOutline(trace: trace, showAll: showAll)
				} else if let error = store.traceErrors[traceId] {
					LoadFailure(title: "Couldn’t load the steps", detail: error) { await store.retryTrace(traceId) }
				} else {
					ProgressView().controlSize(.small).task { await store.loadTrace(traceId) }
				}
			} else {
				Text("No steps recorded.").font(.callout).foregroundStyle(.secondary).help("This run happened before tracing was on.")
			}
		}
	}
}

/// Code or JSON in a scrolling box. Long text shows its first 20,000 characters, with Show All
/// (up to 500,000) and Copy (all of it): laying out megabytes in one Text stalls the window.
/// Code or JSON in a scrolling box, in Xcode's colors (see Highlight), with a copy button on hover.
/// Long text shows its first 20,000 characters, with Show All (up to 500,000) and Copy All: laying
/// out megabytes in one Text stalls the window.
struct CodeBlock: View {
	let text: String
	/// What the text is; nil means JSON when it looks like JSON, else plain.
	var language: Highlight.Language?
	var maxHeight: CGFloat = 220
	@State private var showAll = false
	@State private var hovering = false
	@State private var copied = false

	private static let preview = 20_000
	private static let most = 500_000

	var body: some View {
		let long = text.utf8.count > Self.preview
		VStack(alignment: .leading, spacing: 4) {
			ScrollView(.vertical) {
				Text(content(upTo: showAll ? Self.most : Self.preview))
					.font(.system(.callout, design: .monospaced))
					.textSelection(.enabled)
					.frame(maxWidth: .infinity, alignment: .leading)
					.padding(10)
			}
			.frame(maxHeight: showAll ? maxHeight * 2 : maxHeight)
			.fixedSize(horizontal: false, vertical: true)
			.background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 8))
			.overlay(alignment: .topTrailing) {
				if hovering {
					Button {
						copy(text)
						copied = true
						Task {
							try? await Task.sleep(for: .seconds(1.5))
							copied = false
						}
					} label: {
						Image(systemName: copied ? "checkmark" : "doc.on.doc")
							.contentTransition(.symbolEffect(.replace))
							.frame(width: 22, height: 22)
					}
					.buttonStyle(.borderless)
					.background(.regularMaterial, in: RoundedRectangle(cornerRadius: 6))
					.padding(6)
					.help("Copy")
					.transition(.opacity)
				}
			}
			.onHover { inside in withAnimation(Motion.quick) { hovering = inside } }
			if long {
				HStack(spacing: 12) {
					Button(showAll ? "Show Less" : "Show All") { showAll.toggle() }
					Button("Copy All") { copy(text) }
				}
				.buttonStyle(.link)
				.font(.caption)
			}
		}
	}

	/// The first `limit` characters in color, then how much is left out, in gray (not colored as code).
	private func content(upTo limit: Int) -> AttributedString {
		let language = self.language ?? Highlight.guess(text)
		guard text.utf8.count > limit, let end = text.index(text.startIndex, offsetBy: limit, limitedBy: text.endIndex), end < text.endIndex else {
			return Highlight.attributed(text, as: language)
		}
		var shown = Highlight.attributed(String(text[..<end]), as: language)
		var more = AttributedString("… (\(ByteCountFormatter.string(fromByteCount: Int64(text.utf8.count - text[..<end].utf8.count), countStyle: .file)) more)")
		more.foregroundColor = .secondary
		shown.append(more)
		return shown
	}
}

// MARK: - The trace tree

/// One row of the tree: a span, an event, or a fold of repeated spans. Every row has an id of its
/// own, even when a trace repeats span ids or logs the same event twice.
enum TraceItem: Identifiable {
	case span(SpanNode)
	case event(id: String, Trace.Event)
	case more(id: String, count: Int, sample: Trace.Span, durations: [Double])
	case moreEvents(id: String, count: Int, sample: Trace.Event)

	var id: String {
		switch self {
		case let .span(node): node.span.id
		case let .event(id, _): id
		case let .more(id, _, _, _): id
		case let .moreEvents(id, _, _): id
		}
	}

	/// When it happened, for ordering; a broken time sorts first instead of upsetting the sort.
	var time: Double {
		let time = switch self {
		case let .span(node): node.span.start_us
		case let .event(_, event): event.time_us
		case let .more(_, _, sample, _): sample.start_us
		case let .moreEvents(_, _, sample): sample.time_us
		}
		return time.isFinite ? time : 0
	}
}

final class SpanNode {
	let span: Trace.Span
	var items: [TraceItem] = []
	init(span: Trace.Span) { self.span = span }
	var hasSpans: Bool { items.contains { if case .span = $0 { true } else { false } } }
}

/// A trace as a tree, built once per trace and setting, not on every redraw. It holds up against
/// broken traces: a repeated span id keeps its first span, a span whose parent is missing or is
/// itself sits at the top, and spans whose parents loop back to each other are shown once, the
/// first of the loop at the top.
final class TraceTree {
	let roots: [TraceItem]
	let start: Double
	let total: Double
	/// Every node, to take the tree apart without recursion when it goes (see deinit).
	private let allNodes: [SpanNode]

	init(trace: Trace, showAll: Bool) {
		var nodes: [String: SpanNode] = [:]
		var order: [SpanNode] = []
		for span in trace.spans where nodes[span.id] == nil {
			let node = SpanNode(span: span)
			nodes[span.id] = node
			order.append(node)
		}
		var children: [String: [SpanNode]] = [:]
		var tops: [SpanNode] = []
		for node in order {
			if let parent = node.span.parent_span_id, parent != node.span.id, nodes[parent] != nil {
				children[parent, default: []].append(node)
			} else {
				tops.append(node)
			}
		}
		// Parents take their children walking down from the top, each span once, without recursion
		// (a chain can be thousands deep). Spans never reached are in a loop of parents.
		var placed = Set<String>()
		func place(from top: SpanNode) {
			placed.insert(top.span.id)
			var stack = [top]
			while let node = stack.popLast() {
				for child in children[node.span.id] ?? [] where !placed.contains(child.span.id) {
					placed.insert(child.span.id)
					node.items.append(.span(child))
					stack.append(child)
				}
			}
		}
		for top in tops { place(from: top) }
		for node in order where !placed.contains(node.span.id) {
			tops.append(node)
			place(from: node)
		}
		for (index, event) in trace.events.enumerated() {
			if let id = event.span_id, let node = nodes[id] { node.items.append(.event(id: "event-\(index)", event)) }
		}
		for node in order {
			node.items.sort { $0.time < $1.time }
			node.items = Self.fold(node.items, under: node.span.id)
		}
		// The plumbing (agent bridge, HTTP request, MCP request) is one chain down to the script.
		if !showAll, let script = order.first(where: { $0.span.name == "codemode execute" }) {
			roots = script.items
		} else {
			roots = tops.map(TraceItem.span)
		}
		let starts = trace.spans.map(\.start_us).filter(\.isFinite)
		let ends = trace.spans.map { $0.end_us ?? ($0.start_us + ($0.duration_us ?? 0)) }.filter(\.isFinite)
		start = starts.min() ?? 0
		total = max(1, (ends.max() ?? start) - start)
		allNodes = order
	}

	/// Each node lets go of its children here, while this list still holds them all. Otherwise a
	/// chain thousands deep would free itself one level inside the next and run out of stack.
	deinit {
		for node in allNodes { node.items.removeAll() }
	}

	/// Runs of more than four identical leaf calls, or identical events, keep two and fold the rest,
	/// like the CLI.
	static func fold(_ items: [TraceItem], under parent: String) -> [TraceItem] {
		var out: [TraceItem] = []
		var i = 0
		func key(_ item: TraceItem) -> String? {
			switch item {
			case let .span(node) where !node.hasSpans:
				let s = node.span
				return "span|\(s.name)|\(s.status_code)|\(s.status_message ?? "")|\(s.server ?? "")"
			case let .event(_, e):
				return "event|\(e.event_name ?? "")|\(e.severity_text ?? "")|\(e.attributes?["message"]?.string ?? "")"
			default:
				return nil
			}
		}
		while i < items.count {
			let k = key(items[i])
			var j = i + 1
			while let k, j < items.count, key(items[j]) == k { j += 1 }
			if j - i > 4, case let .span(first) = items[i] {
				out.append(items[i])
				out.append(items[i + 1])
				let rest = items[(i + 2)..<j].compactMap { if case let .span(node) = $0 { node.span.duration_us ?? 0 } else { nil } }
				out.append(.more(id: "more-\(parent)-\(i)", count: rest.count, sample: first.span, durations: rest))
			} else if j - i > 4, case let .event(_, first) = items[i] {
				out.append(items[i])
				out.append(items[i + 1])
				out.append(.moreEvents(id: "more-\(parent)-\(i)", count: j - i - 2, sample: first))
			} else {
				out.append(contentsOf: items[i..<j])
			}
			i = j
		}
		return out
	}
}

/// How far a row at this depth is indented. Capped, so a deep chain stays on screen.
private func indent(_ depth: Int) -> CGFloat { CGFloat(min(depth, 12)) * 18 }

struct TraceOutline: View {
	let trace: Trace
	let showAll: Bool
	@State private var tree: TraceTree?
	@State private var expanded: Set<String> = []

	var body: some View {
		VStack(alignment: .leading, spacing: 2) {
			if let tree {
				if tree.roots.isEmpty {
					Text("No steps recorded.").font(.callout).foregroundStyle(.secondary)
				}
				TraceRows(items: tree.roots, depth: 0, start: tree.start, total: tree.total, expanded: $expanded)
			} else {
				ProgressView().controlSize(.small)
			}
		}
		.padding(10)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(.quaternary.opacity(0.2), in: RoundedRectangle(cornerRadius: 10))
		.task(id: showAll) {
			let built = TraceTree(trace: trace, showAll: showAll)
			tree = built
			// PLUGBOARD_EXPAND=2 also opens the first step (for snapshots of a call's detail).
			if ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] == "2", case let .span(node)? = built.roots.first { expanded.insert(node.span.id) }
		}
	}
}

/// One level of the tree: its first 50 rows, then more on request, so a script that made
/// thousands of different calls doesn't lay out thousands of rows when it opens.
private struct TraceRows: View {
	let items: [TraceItem]
	let depth: Int
	let start: Double
	let total: Double
	@Binding var expanded: Set<String>
	@State private var shown = 50

	var body: some View {
		ForEach(items.prefix(shown)) { item in
			TraceItemView(item: item, depth: depth, start: start, total: total, expanded: $expanded)
		}
		if items.count > shown {
			let rest = items.count - shown
			Button(rest > 500 ? "Show 500 More of \(rest.formatted())" : "Show \(rest.formatted()) More") { shown += 500 }
				.buttonStyle(.link)
				.font(.callout)
				.padding(.leading, indent(depth) + 18)
				.padding(.vertical, 2)
		}
	}
}

private struct TraceItemView: View {
	@Environment(Store.self) private var store
	let item: TraceItem
	let depth: Int
	let start: Double
	let total: Double
	@Binding var expanded: Set<String>

	var body: some View {
		switch item {
		case let .span(node):
			spanRow(node)
			if expanded.contains(node.span.id) {
				if hasDetail(node.span) { SpanDetail(span: node.span).padding(.leading, indent(depth + 1) + 18).padding(.vertical, 4) }
				TraceRows(items: node.items, depth: depth + 1, start: start, total: total, expanded: $expanded)
			}
		case let .event(_, event):
			EventRow(event: event).padding(.leading, indent(depth) + 18)
		case let .more(_, count, sample, durations):
			HStack(spacing: 8) {
				Image(systemName: "ellipsis").foregroundStyle(.tertiary).frame(width: 12)
				Text("\(count.formatted()) more \(callName(sample))").foregroundStyle(.secondary).lineLimit(1)
				if sample.failed { Text("same error").foregroundStyle(.red) }
				Spacer()
				if let low = durations.min(), let high = durations.max() {
					Text("\(formatMicroseconds(low))–\(formatMicroseconds(high))").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
				}
			}
			.font(.callout)
			.padding(.leading, indent(depth))
			.padding(.vertical, 2)
		case let .moreEvents(_, count, _):
			HStack(spacing: 6) {
				Image(systemName: "ellipsis").foregroundStyle(.tertiary).font(.caption)
				Text("\(count.formatted()) more of the same").font(.caption).foregroundStyle(.secondary)
			}
			.padding(.leading, indent(depth) + 18)
			.padding(.vertical, 1)
		}
	}

	private func hasDetail(_ span: Trace.Span) -> Bool {
		span.failed || span.attributes?["gen_ai.tool.call.arguments"] != nil || span.attributes?["gen_ai.tool.call.result"] != nil
	}

	private func callName(_ span: Trace.Span) -> String {
		let name = span.name.hasPrefix("tools/call ") ? String(span.name.dropFirst("tools/call ".count)) : span.displayName
		return String(name.prefix(200))
	}

	private func spanRow(_ node: SpanNode) -> some View {
		let span = node.span
		let openable = !node.items.isEmpty || hasDetail(span)
		let isOpen = expanded.contains(span.id)
		let duration = span.duration_us ?? 0
		return Button {
			guard openable else { return }
			withAnimation(Motion.standard) {
				if isOpen { expanded.remove(span.id) } else { expanded.insert(span.id) }
			}
		} label: {
			HStack(spacing: 8) {
				Image(systemName: "chevron.right")
					.font(.caption2.weight(.semibold))
					.foregroundStyle(openable ? Color.secondary : Color.clear)
					.rotationEffect(.degrees(isOpen ? 90 : 0))
					.frame(width: 10)
				if let server = span.server {
					ServerIcon(name: server, kind: store.server(named: server)?.kind ?? "http", size: 16)
				} else {
					Image(systemName: span.isServer ? "arrow.down.circle" : span.isClient ? "arrow.up.right.circle" : "circle.dotted")
						.foregroundStyle(.secondary)
						.frame(width: 16)
				}
				Text(callName(span)).fontWeight(depth == 0 ? .medium : .regular).lineLimit(1)
				if let server = span.server, !span.name.contains(server) {
					Text(server).foregroundStyle(.secondary).lineLimit(1)
				}
				if span.failed {
					Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
				}
				if span.open {
					Text("still running").font(.caption).foregroundStyle(.orange)
				}
				Spacer(minLength: 12)
				WaterfallBar(start: (span.start_us - start) / total, length: duration / total, color: span.failed ? .red : span.open ? .orange : .accentColor, dashed: span.open)
				Text(span.open ? "…" : formatMicroseconds(duration))
					.font(.caption.monospacedDigit())
					.foregroundStyle(durationColor(duration))
					.frame(width: 56, alignment: .trailing)
			}
			.font(.callout)
			.padding(.leading, indent(depth))
			.padding(.vertical, 3)
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
	}
}

/// A call opened up: why it failed, what went in, what came out, and every attribute on request.
private struct SpanDetail: View {
	let span: Trace.Span

	var body: some View {
		VStack(alignment: .leading, spacing: 8) {
			if span.failed {
				Label(shortened(span.status_message ?? span.error_type ?? "Failed", to: 2_000), systemImage: "xmark.octagon.fill")
					.font(.callout)
					.foregroundStyle(.red)
					.textSelection(.enabled)
			}
			if let arguments = span.attributes?["gen_ai.tool.call.arguments"]?.string {
				Text("Arguments").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
				CodeBlock(text: PrettyJSON.format(arguments), maxHeight: 160)
			}
			if let result = span.attributes?["gen_ai.tool.call.result"]?.string {
				Text("Result").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
				CodeBlock(text: PrettyJSON.readable(result), maxHeight: 200)
			}
			Collapsible("All attributes", detail: "\(span.attributes?.objectKeys.count ?? 0)") {
				VStack(alignment: .leading, spacing: 2) {
					ForEach(span.attributes?.objectKeys ?? [], id: \.self) { key in
						HStack(alignment: .top) {
							Text(key).foregroundStyle(.secondary).frame(width: 220, alignment: .leading).lineLimit(2)
							Text(shortened(span.attributes?[key]?.string ?? "…", to: 500)).textSelection(.enabled).lineLimit(3)
						}
						.font(.caption.monospaced())
					}
				}
			}
		}
	}
}

/// Payload previews indented for reading when they are JSON. Formatted once per text and kept, since
/// a view asks again on every redraw; past 256 KB the text is shown as it came.
enum PrettyJSON {
	nonisolated(unsafe) private static let cache: NSCache<NSString, NSString> = {
		let cache = NSCache<NSString, NSString>()
		cache.countLimit = 200
		return cache
	}()

	static func format(_ text: String) -> String {
		guard text.utf8.count <= 256 * 1024 else { return text }
		if let known = cache.object(forKey: text as NSString) { return known as String }
		var formatted = text
		if let data = text.data(using: .utf8),
		   let object = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
		   JSONSerialization.isValidJSONObject(object),
		   let pretty = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
		   let string = String(data: pretty, encoding: .utf8) {
			formatted = string
		}
		cache.setObject(formatted as NSString, forKey: text as NSString)
		return formatted
	}

	/// A direct call as the daemon records it, `server__tool({…})` on one line, with its arguments
	/// indented. Anything else (a script) is left as it is.
	static func call(_ code: String) -> String {
		let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
		guard trimmed.hasSuffix(")"), let open = trimmed.firstIndex(of: "(") else { return code }
		let name = trimmed[..<open]
		guard !name.isEmpty, name.allSatisfy({ $0.isLetter || $0.isNumber || "_$.".contains($0) }) else { return code }
		let arguments = String(trimmed[trimmed.index(after: open)..<trimmed.index(before: trimmed.endIndex)])
		let pretty = format(arguments)
		return pretty == arguments ? code : "\(name)(\(pretty))"
	}

	/// A tool's result made readable. MCP results wrap their text in content items
	/// (`[{"type": "text", "text": "…"}]`, or the same under "content"), which shows as one long
	/// string full of \n: this shows the text itself, with its line breaks, indented when it is
	/// JSON too. Other JSON is indented; anything else comes as it is.
	static func readable(_ text: String) -> String {
		guard text.utf8.count <= 256 * 1024 else { return text }
		let key = "readable\u{0}\(text)" as NSString
		if let known = cache.object(forKey: key) { return known as String }
		var result = format(text)
		if let data = text.data(using: .utf8), let object = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) {
			let items = (object as? [Any]) ?? ((object as? [String: Any])?["content"] as? [Any])
			let texts = items?.compactMap { ($0 as? [String: Any])?["text"] as? String } ?? []
			if let items, !items.isEmpty, texts.count == items.count {
				result = texts.map(format).joined(separator: "\n\n")
			}
		}
		cache.setObject(result as NSString, forKey: key)
		return result
	}
}

/// Health changes and other events, in words.
private struct EventRow: View {
	let event: Trace.Event

	var body: some View {
		HStack(spacing: 6) {
			Image(systemName: icon).foregroundStyle(color).font(.caption)
			Text(shortened(text, to: 300)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
		}
		.padding(.vertical, 1)
	}

	private var level: String { (event.severity_text ?? "").uppercased() }
	private var icon: String { level == "ERROR" ? "xmark.circle.fill" : level == "WARN" ? "exclamationmark.triangle.fill" : "circle.fill" }
	private var color: Color { level == "ERROR" ? .red : level == "WARN" ? .orange : .secondary.opacity(0.5) }

	private var text: String {
		let name = (event.event_name ?? "event").replacingOccurrences(of: "plugboard.", with: "")
		let attributes = event.attributes
		let state: (String?) -> String = { value in
			switch value {
			case "ok": "connected"
			case "sleeping": "idle"
			case "needs-auth": "needs sign-in"
			default: value ?? "?"
			}
		}
		switch event.event_name {
		case "plugboard.upstream.health":
			let message = attributes?["message"]?.string.map { " · \($0)" } ?? ""
			return "\(state(attributes?["plugboard.health.from"]?.string)) → \(state(attributes?["plugboard.health.to"]?.string))\(message)"
		case "plugboard.upstream.closed":
			return "connection closed (\(attributes?["reason"]?.string ?? "closed"))"
		case "plugboard.upstream.dropped":
			return "connection dropped"
		case "plugboard.approval":
			return attributes?["plugboard.approval.approved"]?.string == "true" ? "approved by the user" : "declined"
		default:
			return name
		}
	}
}
