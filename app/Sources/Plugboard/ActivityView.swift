import SwiftUI

/// Recent runs, each opening in steps: what happened, then which tools it called, then each call's
/// arguments, result, and timing. The same story `plug trace show` tells in the terminal.
///
/// A plain stack in a scroll view, not a List: a run opens in place and only the rows under it move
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
					VStack(alignment: .leading, spacing: 0) {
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
				Text(run.summary).font(.system(.body, design: .monospaced)).lineLimit(1)
				HStack(spacing: 6) {
					Chip(text: run.client, symbol: "sparkles", color: .purple)
					Text(run.date, format: .relative(presentation: .named)).font(.caption).foregroundStyle(.secondary)
					Text("·").foregroundStyle(.tertiary)
					Text(plural(run.calls.count, "call")).font(.caption).foregroundStyle(.secondary)
					if run.failedCalls > 0 { Text("\(run.failedCalls) failed").font(.caption.weight(.medium)).foregroundStyle(.red) }
				}
				if !run.calls.isEmpty {
					HStack(spacing: 6) {
						ForEach(run.callGroups.prefix(4), id: \.tool) { group in
							ToolChip(tool: group.tool, count: group.count, failed: group.failed)
						}
						if run.callGroups.count > 4 { Text("+\(run.callGroups.count - 4) more").font(.caption).foregroundStyle(.secondary) }
					}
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
struct ToolChip: View {
	@Environment(Store.self) private var store
	let tool: String
	let count: Int
	let failed: Int

	private var server: Server? { store.servers.first { tool.hasPrefix($0.toolPrefix) } }

	var body: some View {
		HStack(spacing: 5) {
			ServerIcon(name: server?.name ?? String(tool.prefix(while: { $0 != "_" })), kind: server?.kind ?? "http", size: 14)
			Text(server.map { String(tool.dropFirst($0.toolPrefix.count)) } ?? tool).lineLimit(1)
			if count > 1 { Text("×\(count)").foregroundStyle(.secondary) }
			if failed > 0 { Image(systemName: "xmark.circle.fill").foregroundStyle(.red) }
		}
		.font(.caption)
		.padding(.horizontal, 7)
		.padding(.vertical, 3)
		.background(.quaternary.opacity(0.6), in: Capsule())
	}
}

struct RunDetail: View {
	@Environment(Store.self) private var store
	let run: Execution
	@State private var showAll = false

	var body: some View {
		VStack(alignment: .leading, spacing: 12) {
			if let error = run.error {
				Label(error, systemImage: "xmark.octagon.fill")
					.font(.callout)
					.foregroundStyle(.red)
					.padding(10)
					.frame(maxWidth: .infinity, alignment: .leading)
					.background(.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
			}
			let lines = run.code.split(separator: "\n").count
			Collapsible("Script", detail: plural(lines, "line")) {
				CodeBlock(text: run.code)
			}
			if let output = run.outputPreview, !output.isEmpty {
				Collapsible("Output", detail: plural(output.count, "character")) {
					CodeBlock(text: output)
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

struct CodeBlock: View {
	let text: String
	var maxHeight: CGFloat = 220

	var body: some View {
		ScrollView(.vertical) {
			Text(text)
				.font(.system(.callout, design: .monospaced))
				.textSelection(.enabled)
				.frame(maxWidth: .infinity, alignment: .leading)
				.padding(10)
		}
		.frame(maxHeight: maxHeight)
		.fixedSize(horizontal: false, vertical: true)
		.background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 8))
	}
}

// MARK: - The trace tree

/// One row of the tree: a span, an event, or a fold of repeated spans.
private enum TraceItem: Identifiable {
	case span(SpanNode)
	case event(Trace.Event)
	case more(count: Int, sample: Trace.Span, durations: [Double])

	var id: String {
		switch self {
		case let .span(node): node.span.id
		case let .event(event): "e\(event.time_us)\(event.event_name ?? "")\(event.span_id ?? "")"
		case let .more(count, sample, _): "more-\(sample.id)-\(count)"
		}
	}
}

private final class SpanNode {
	let span: Trace.Span
	var items: [TraceItem] = []
	init(span: Trace.Span) { self.span = span }
	var hasSpans: Bool { items.contains { if case .span = $0 { true } else { false } } }
}

struct TraceOutline: View {
	@Environment(Store.self) private var store
	let trace: Trace
	let showAll: Bool
	@State private var expanded: Set<String> = []

	var body: some View {
		let (roots, start, end) = build()
		VStack(alignment: .leading, spacing: 2) {
			ForEach(roots) { item in
				TraceItemView(item: item, depth: 0, start: start, total: max(1, end - start), expanded: $expanded)
			}
		}
		.padding(10)
		.background(.quaternary.opacity(0.2), in: RoundedRectangle(cornerRadius: 10))
		.onAppear {
			// PLUGBOARD_EXPAND=2 also opens the first step (for snapshots of a call's detail).
			if ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] == "2", case let .span(node)? = roots.first { expanded.insert(node.span.id) }
		}
	}

	/// The tree, its time window, and, unless showing everything, only the script's own steps.
	private func build() -> ([TraceItem], Double, Double) {
		let ids = Set(trace.spans.map(\.id))
		var nodes: [String: SpanNode] = [:]
		for span in trace.spans { nodes[span.id] = SpanNode(span: span) }
		var roots: [SpanNode] = []
		for span in trace.spans {
			guard let node = nodes[span.id] else { continue }
			if let parent = span.parent_span_id, ids.contains(parent), let parentNode = nodes[parent] {
				parentNode.items.append(.span(node))
			} else {
				roots.append(node)
			}
		}
		for event in trace.events {
			if let id = event.span_id, let node = nodes[id] { node.items.append(.event(event)) }
		}
		for node in nodes.values {
			node.items.sort { time($0) < time($1) }
			node.items = fold(node.items)
		}
		var top = roots.map { TraceItem.span($0) }
		// The plumbing (agent bridge, HTTP request, MCP request) is one chain down to the script.
		if !showAll, let script = nodes.values.first(where: { $0.span.name == "codemode execute" }) {
			top = script.items
		}
		let spans = trace.spans
		let start = spans.map(\.start_us).min() ?? 0
		let end = spans.map { $0.end_us ?? ($0.start_us + ($0.duration_us ?? 0)) }.max() ?? start
		return (top, start, end)
	}

	private func time(_ item: TraceItem) -> Double {
		switch item {
		case let .span(node): node.span.start_us
		case let .event(event): event.time_us
		case let .more(_, sample, _): sample.start_us
		}
	}

	/// Runs of more than four identical leaf calls keep two and fold the rest, like the CLI.
	private func fold(_ items: [TraceItem]) -> [TraceItem] {
		var out: [TraceItem] = []
		var i = 0
		func key(_ item: TraceItem) -> String? {
			guard case let .span(node) = item, !node.hasSpans else { return nil }
			let s = node.span
			return "\(s.name)|\(s.status_code)|\(s.status_message ?? "")|\(s.server ?? "")"
		}
		while i < items.count {
			let k = key(items[i])
			var j = i + 1
			while let k, j < items.count, key(items[j]) == k { j += 1 }
			if j - i > 4, case let .span(first) = items[i] {
				out.append(items[i])
				out.append(items[i + 1])
				let rest = items[(i + 2)..<j].compactMap { if case let .span(node) = $0 { node.span.duration_us ?? 0 } else { nil } }
				out.append(.more(count: rest.count, sample: first.span, durations: rest))
			} else {
				out.append(contentsOf: items[i..<j])
			}
			i = j
		}
		return out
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
				if hasDetail(node.span) { SpanDetail(span: node.span).padding(.leading, CGFloat(depth + 1) * 18 + 18).padding(.vertical, 4) }
				ForEach(node.items) { child in
					TraceItemView(item: child, depth: depth + 1, start: start, total: total, expanded: $expanded)
				}
			}
		case let .event(event):
			EventRow(event: event).padding(.leading, CGFloat(depth) * 18 + 18)
		case let .more(count, sample, durations):
			HStack(spacing: 8) {
				Image(systemName: "ellipsis").foregroundStyle(.tertiary).frame(width: 12)
				Text("\(count) more \(callName(sample))").foregroundStyle(.secondary)
				if sample.failed { Text("same error").foregroundStyle(.red) }
				Spacer()
				if let low = durations.min(), let high = durations.max() {
					Text("\(formatMicroseconds(low))–\(formatMicroseconds(high))").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
				}
			}
			.font(.callout)
			.padding(.leading, CGFloat(depth) * 18)
			.padding(.vertical, 2)
		}
	}

	private func hasDetail(_ span: Trace.Span) -> Bool {
		span.failed || span.attributes?["gen_ai.tool.call.arguments"] != nil || span.attributes?["gen_ai.tool.call.result"] != nil
	}

	private func callName(_ span: Trace.Span) -> String {
		span.name.hasPrefix("tools/call ") ? String(span.name.dropFirst("tools/call ".count)) : span.displayName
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
					ServerIcon(name: server, kind: store.servers.first { $0.name == server }?.kind ?? "http", size: 16)
				} else {
					Image(systemName: span.isServer ? "arrow.down.circle" : span.isClient ? "arrow.up.right.circle" : "circle.dotted")
						.foregroundStyle(.secondary)
						.frame(width: 16)
				}
				Text(callName(span)).fontWeight(depth == 0 ? .medium : .regular).lineLimit(1)
				if let server = span.server, !span.name.contains(server) {
					Text(server).foregroundStyle(.secondary)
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
			.padding(.leading, CGFloat(depth) * 18)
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
				Label(span.status_message ?? span.error_type ?? "Failed", systemImage: "xmark.octagon.fill")
					.font(.callout)
					.foregroundStyle(.red)
					.textSelection(.enabled)
			}
			if let arguments = span.attributes?["gen_ai.tool.call.arguments"]?.string {
				Text("Arguments").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
				CodeBlock(text: pretty(arguments), maxHeight: 160)
			}
			if let result = span.attributes?["gen_ai.tool.call.result"]?.string {
				Text("Result").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
				CodeBlock(text: pretty(result), maxHeight: 200)
			}
			Collapsible("All attributes", detail: "\(span.attributes?.objectKeys.count ?? 0)") {
				VStack(alignment: .leading, spacing: 2) {
					ForEach(span.attributes?.objectKeys ?? [], id: \.self) { key in
						HStack(alignment: .top) {
							Text(key).foregroundStyle(.secondary).frame(width: 220, alignment: .leading)
							Text(span.attributes?[key]?.string ?? "…").textSelection(.enabled).lineLimit(3)
						}
						.font(.caption.monospaced())
					}
				}
			}
		}
	}

	/// Previews are JSON when they fit; indent them for reading.
	private func pretty(_ text: String) -> String {
		guard let data = text.data(using: .utf8),
		      let object = try? JSONSerialization.jsonObject(with: data),
		      let formatted = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]),
		      let string = String(data: formatted, encoding: .utf8)
		else { return text }
		return string
	}
}

/// Health changes and other events, in words.
private struct EventRow: View {
	let event: Trace.Event

	var body: some View {
		HStack(spacing: 6) {
			Image(systemName: icon).foregroundStyle(color).font(.caption)
			Text(text).font(.caption).foregroundStyle(.secondary).lineLimit(1)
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
