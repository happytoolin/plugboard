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
	/// Its time not spent in its children, as trace viewers show it.
	var selfTime: Double = 0
	/// Its spans one level down, folded ones included.
	var childCount = 0
	init(span: Trace.Span) { self.span = span }
	var hasSpans: Bool { items.contains { if case .span = $0 { true } else { false } } }

	var events: [Trace.Event] {
		items.compactMap { item in
			switch item {
			case let .event(_, event): event
			case let .moreEvents(_, _, sample): sample
			default: nil
			}
		}
	}

	/// Its time less the time its children cover (overlapping children counted once).
	func measureSelfTime() {
		let begin = span.start_us
		let end = span.end
		guard begin.isFinite, end.isFinite, end >= begin else { return }
		let children = items.compactMap { item -> (Double, Double)? in
			guard case let .span(child) = item, child.span.start_us.isFinite, child.span.end.isFinite else { return nil }
			return (max(child.span.start_us, begin), min(child.span.end, end))
		}.sorted { $0.0 < $1.0 }
		var covered = 0.0
		var cursor = begin
		for (from, to) in children where to > cursor {
			covered += to - max(from, cursor)
			cursor = to
		}
		selfTime = max(0, end - begin - covered)
	}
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
	let allNodes: [SpanNode]
	/// The spans shown (under the run, or everything with the plumbing), top down in time order,
	/// folded repeats included.
	let shown: [ShownSpan]
	/// The critical path, as Jaeger and Datadog draw it: for each span on it, the stretches of its
	/// time nothing under it was running for. Shorten these and the run gets shorter.
	let critical: [String: [ClosedRange<Double>]]
	/// Each service's share of the time, by self time (Datadog's "% exec time"), the most first.
	let services: [ServiceShare]
	/// The spans by service and operation (Datadog's span list), the most self time first.
	let groups: [SpanGroup]
	/// The self time of every span shown, together.
	let selfTotal: Double
	/// How deep the tree goes, counting from 1.
	var depth: Int { (shown.map(\.depth).max() ?? -1) + 1 }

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
			node.measureSelfTime()
		}
		// The plumbing (agent bridge, HTTP request, MCP request) leads down to the run itself: the
		// script, or for a direct call the tool call. Without the plumbing, the run is the top.
		let script = order.first { $0.span.name == "codemode execute" }
		let calls = order.filter { $0.span.server != nil && nodes[$0.span.parent_span_id ?? ""]?.span.server == nil }
		let top: [SpanNode] = showAll ? tops : script.map { [$0] } ?? (calls.isEmpty ? tops : calls)
		// The time line runs from the first span shown to the last, before folding hides any.
		var low = Double.infinity
		var high = -Double.infinity
		var shown: [ShownSpan] = []
		var walk: [(SpanNode, Int)] = top.reversed().map { ($0, 0) }
		while let (node, depth) = walk.popLast() {
			shown.append(ShownSpan(node: node, depth: depth))
			if node.span.start_us.isFinite { low = min(low, node.span.start_us) }
			if node.span.end.isFinite { high = max(high, node.span.end) }
			for case let .span(child) in node.items.reversed() { walk.append((child, depth + 1)) }
		}
		self.shown = shown
		critical = Self.criticalPath(from: top)
		var byService: [String: ServiceShare] = [:]
		var byOperation: [String: SpanGroup] = [:]
		for entry in shown {
			let span = entry.node.span
			byService[span.service, default: ServiceShare(service: span.service)].add(entry.node)
			byOperation["\(span.service)\u{0}\(span.operation)", default: SpanGroup(service: span.service, operation: span.operation)].add(entry.node)
		}
		let services = byService.values.sorted { ($0.selfTime, $1.service) > ($1.selfTime, $0.service) }
		self.services = services
		groups = byOperation.values.sorted { ($0.selfTime, $1.id) > ($1.selfTime, $0.id) }
		selfTotal = services.reduce(0) { $0 + $1.selfTime }
		for node in order {
			node.items = Self.fold(node.items, under: node.span.id)
			node.childCount = node.items.reduce(0) { count, item in
				switch item {
				case .span: count + 1
				case let .more(_, more, _, _): count + more
				default: count
				}
			}
		}
		roots = top.map(TraceItem.span)
		start = low.isFinite ? low : 0
		total = max(1, high.isFinite ? high - start : 1)
		allNodes = order
	}

	/// Walks back from the end of each top span: the child that finished last is what it waited on,
	/// then whichever finished before that child started, and so on down; the gaps between are the
	/// span's own. Without recursion, so a deep chain is fine.
	static func criticalPath(from tops: [SpanNode]) -> [String: [ClosedRange<Double>]] {
		struct Frame {
			let node: SpanNode
			var cursor: Double
			let children: [SpanNode]
			var next = 0
		}
		func frame(_ node: SpanNode, until end: Double) -> Frame {
			let children = node.items.compactMap { item -> SpanNode? in
				guard case let .span(child) = item, child.span.start_us.isFinite, child.span.end.isFinite else { return nil }
				return child
			}.sorted { $0.span.end > $1.span.end }
			return Frame(node: node, cursor: min(end, node.span.end), children: children)
		}
		var path: [String: [ClosedRange<Double>]] = [:]
		func own(_ node: SpanNode, _ from: Double, _ to: Double) {
			if to > from { path[node.span.id, default: []].append(from...to) }
		}
		for top in tops where top.span.start_us.isFinite && top.span.end.isFinite {
			var stack = [frame(top, until: top.span.end)]
			while var current = stack.popLast() {
				let begin = current.node.span.start_us
				if current.next < current.children.count {
					let child = current.children[current.next]
					current.next += 1
					// A child that starts after the cursor ran while nothing was waiting on it.
					guard child.span.start_us < current.cursor, current.cursor > begin else {
						stack.append(current)
						continue
					}
					let end = min(child.span.end, current.cursor)
					own(current.node, end, current.cursor)
					current.cursor = max(child.span.start_us, begin)
					stack.append(current)
					stack.append(frame(child, until: end))
				} else {
					own(current.node, begin, current.cursor)
				}
			}
		}
		return path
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

/// A span in the trace as shown, and how deep it sits.
struct ShownSpan {
	let node: SpanNode
	let depth: Int
}

/// One service's part of a trace.
struct ServiceShare: Identifiable {
	let service: String
	var selfTime = 0.0
	var spans = 0
	var errors = 0
	var id: String { service }

	init(service: String) { self.service = service }

	mutating func add(_ node: SpanNode) {
		selfTime += node.selfTime
		spans += 1
		if node.span.failed { errors += 1 }
	}
}

/// The spans with one service and operation, as Datadog's span list groups them.
struct SpanGroup: Identifiable {
	let service: String
	let operation: String
	var nodes: [SpanNode] = []
	var selfTime = 0.0
	var totalTime = 0.0
	var errors = 0
	var id: String { "\(service)\u{0}\(operation)" }
	var average: Double { nodes.isEmpty ? 0 : totalTime / Double(nodes.count) }

	init(service: String, operation: String) {
		self.service = service
		self.operation = operation
	}

	mutating func add(_ node: SpanNode) {
		nodes.append(node)
		selfTime += node.selfTime
		totalTime += node.span.duration_us ?? max(0, node.span.end - node.span.start_us)
		if node.span.failed { errors += 1 }
	}
}

/// One line of the trace as shown: a span at its depth, a fold of repeats, or an opened span's detail.
struct TraceLine: Identifiable {
	enum Content {
		case span(SpanNode)
		case more(count: Int, sample: Trace.Span, durations: [Double])
		case detail(SpanNode)
	}

	let id: String
	let content: Content
	let depth: Int
}

extension TraceTree {
	/// The lines on screen, in order. A span's children follow it unless it is collapsed, and an
	/// opened span's detail comes right under it. Events show on the bars and in the detail, not as
	/// lines. Walked without recursion, so a deep chain is fine.
	func lines(collapsed: Set<String>, opened: Set<String>) -> [TraceLine] {
		var out: [TraceLine] = []
		var stack: [(TraceItem, Int)] = roots.reversed().map { ($0, 0) }
		while let (item, depth) = stack.popLast() {
			switch item {
			case let .span(node):
				out.append(TraceLine(id: node.span.id, content: .span(node), depth: depth))
				if opened.contains(node.span.id) { out.append(TraceLine(id: "detail-\(node.span.id)", content: .detail(node), depth: depth + 1)) }
				if !collapsed.contains(node.span.id) {
					for child in node.items.reversed() {
						switch child {
						case .span, .more: stack.append((child, depth + 1))
						default: break
						}
					}
				}
			case let .more(id, count, sample, durations):
				out.append(TraceLine(id: id, content: .more(count: count, sample: sample, durations: durations), depth: depth))
			case .event, .moreEvents:
				break
			}
		}
		return out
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
		} else if let text = cutTextContent(text) {
			result = text
		}
		cache.setObject(result as NSString, forKey: key)
		return result
	}

	/// The text of an MCP result the log cut short, so no longer JSON: what follows the first
	/// `"text":"`, its escapes undone, and "…" where it was cut.
	static func cutTextContent(_ text: String) -> String? {
		let trimmed = text.drop { $0.isWhitespace }
		guard trimmed.hasPrefix("[{") || trimmed.hasPrefix("{\"content\""), let marker = trimmed.range(of: "\"text\":\"") else { return nil }
		var out = ""
		var escaped = false
		var iterator = trimmed[marker.upperBound...].makeIterator()
		while let character = iterator.next() {
			if escaped {
				switch character {
				case "n": out.append("\n")
				case "t": out.append("\t")
				case "r": break
				case "u":
					var hex = ""
					while hex.count < 4, let digit = iterator.next() { hex.append(digit) }
					if let value = UInt32(hex, radix: 16), let scalar = Unicode.Scalar(value) { out.unicodeScalars.append(scalar) }
				default: out.append(character)
				}
				escaped = false
			} else if character == "\\" {
				escaped = true
			} else if character == "\"" {
				return out
			} else {
				out.append(character)
			}
		}
		return out + "…"
	}
}

/// Health changes and other events, in words.
struct EventRow: View {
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
