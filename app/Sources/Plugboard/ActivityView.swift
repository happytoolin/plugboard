import SwiftUI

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

/// One line of the steps as shown: a row of the tree at its depth, or an opened step's detail.
struct TraceLine: Identifiable {
	enum Content {
		case item(TraceItem)
		case detail(Trace.Span)
	}

	let id: String
	let content: Content
	let depth: Int
}

extension TraceTree {
	/// The lines on screen, in order, given which steps are open: an open step's detail and children
	/// follow it. Walked without recursion, so a deep open chain is fine.
	func lines(expanded: Set<String>) -> [TraceLine] {
		var out: [TraceLine] = []
		var stack: [(TraceItem, Int)] = roots.reversed().map { ($0, 0) }
		while let (item, depth) = stack.popLast() {
			out.append(TraceLine(id: item.id, content: .item(item), depth: depth))
			guard case let .span(node) = item, expanded.contains(node.span.id) else { continue }
			if Self.hasDetail(node.span) { out.append(TraceLine(id: "detail-\(node.span.id)", content: .detail(node.span), depth: depth + 1)) }
			stack.append(contentsOf: node.items.reversed().map { ($0, depth + 1) })
		}
		return out
	}

	/// A step with something to show when opened: why it failed, or what went in and came out.
	static func hasDetail(_ span: Trace.Span) -> Bool {
		span.failed || span.attributes?["gen_ai.tool.call.arguments"] != nil || span.attributes?["gen_ai.tool.call.result"] != nil
	}
}

/// The steps of a run. The tree is flattened into the lines on screen, and past 15 lines they go in
/// a lazy list of their own height: only the lines in view are made, so a trace of 30,000 steps
/// opens and scrolls like a short one, all of it reachable.
struct TraceOutline: View {
	let trace: Trace
	let showAll: Bool
	@State private var tree: TraceTree?
	@State private var expanded: Set<String> = []

	/// Up to this many lines the steps take their own height; past it, a scrolling box.
	private static let inline = 15

	var body: some View {
		Group {
			if let tree {
				let lines = tree.lines(expanded: expanded)
				if lines.isEmpty {
					Text("No steps recorded.").font(.callout).foregroundStyle(.secondary)
				} else if lines.count <= Self.inline {
					VStack(alignment: .leading, spacing: 2) {
						ForEach(lines) { TraceLineView(line: $0, start: tree.start, total: tree.total, expanded: $expanded) }
					}
				} else {
					ScrollView {
						LazyVStack(alignment: .leading, spacing: 2) {
							ForEach(lines) { TraceLineView(line: $0, start: tree.start, total: tree.total, expanded: $expanded) }
						}
					}
					.frame(height: 480)
				}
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

/// One line of the steps: a step, an event, a fold of repeats, or an opened step's detail.
private struct TraceLineView: View {
	@Environment(Store.self) private var store
	let line: TraceLine
	let start: Double
	let total: Double
	@Binding var expanded: Set<String>

	var body: some View {
		switch line.content {
		case let .detail(span):
			SpanDetail(span: span).padding(.leading, indent(line.depth) + 18).padding(.vertical, 4)
		case let .item(.span(node)):
			spanRow(node)
		case let .item(.event(_, event)):
			EventRow(event: event).padding(.leading, indent(line.depth) + 18)
		case let .item(.more(_, count, sample, durations)):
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
			.padding(.leading, indent(line.depth))
			.padding(.vertical, 2)
		case let .item(.moreEvents(_, count, _)):
			HStack(spacing: 6) {
				Image(systemName: "ellipsis").foregroundStyle(.tertiary).font(.caption)
				Text("\(count.formatted()) more of the same").font(.caption).foregroundStyle(.secondary)
			}
			.padding(.leading, indent(line.depth) + 18)
			.padding(.vertical, 1)
		}
	}

	private func callName(_ span: Trace.Span) -> String {
		let name = span.name.hasPrefix("tools/call ") ? String(span.name.dropFirst("tools/call ".count)) : span.displayName
		return String(name.prefix(200))
	}

	private func spanRow(_ node: SpanNode) -> some View {
		let span = node.span
		let depth = line.depth
		let openable = !node.items.isEmpty || TraceTree.hasDetail(span)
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
struct SpanDetail: View {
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
