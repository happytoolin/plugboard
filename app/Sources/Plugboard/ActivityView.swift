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

	/// Each node lets go of its children here, while this list still holds them all. Otherwise a
	/// chain thousands deep would free itself one level inside the next and run out of stack.
	deinit {
		for node in allNodes { node.items.removeAll() }
	}

	/// Runs of more than 500 identical leaf calls, or more than four identical events, keep two and
	/// fold the rest.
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
			// Every call shows; only a run of hundreds of identical calls folds, to keep the page light.
			if j - i > 500, case let .span(first) = items[i] {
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
		   let parsed = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
		   case let object = unpacked(parsed),
		   JSONSerialization.isValidJSONObject(object),
		   let pretty = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
		   let string = String(data: pretty, encoding: .utf8) {
			formatted = string
		}
		cache.setObject(formatted as NSString, forKey: text as NSString)
		return formatted
	}

	/// JSON stored as a string inside JSON (`"body": "{\\"error\\": …}"`) taken out, so it is indented
	/// like the rest instead of one escaped line. Only strings that are wholly an object or an array.
	static func unpacked(_ value: Any, depth: Int = 0) -> Any {
		guard depth < 8 else { return value }
		switch value {
		case let string as String:
			guard let inner = embedded(string) else { return value }
			return unpacked(inner, depth: depth + 1)
		case let array as [Any]:
			return array.map { unpacked($0, depth: depth + 1) }
		case let object as [String: Any]:
			return object.mapValues { unpacked($0, depth: depth + 1) }
		default:
			return value
		}
	}

	/// A string that is a JSON object or array, parsed.
	private static func embedded(_ string: String) -> Any? {
		let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
		guard trimmed.utf8.count <= 256 * 1024, let first = trimmed.first, let last = trimmed.last,
		      (first == "{" && last == "}") || (first == "[" && last == "]"),
		      let data = trimmed.data(using: .utf8),
		      let object = try? JSONSerialization.jsonObject(with: data),
		      object is [String: Any] || object is [Any]
		else { return nil }
		return object
	}

	/// Keys a reply uses for its own words about what happened, the most telling first.
	private static let gistKeys = ["error", "error_message", "errorMessage", "message", "detail", "reason"]
	private static let errorKeys: Set<String> = ["error", "error_message", "errorMessage"]
	private static let errorStatuses: Set<String> = ["error", "failed", "failure", "fail"]

	/// A reply's own words about what happened, and whether it says they are an error.
	struct Gist: Equatable, Sendable {
		let text: String
		/// The words came from an `error` field, or sit beside `"status": "error"`, `"ok": false` or
		/// `"success": false`. The reply's say only: the call still succeeded as far as MCP goes.
		let error: Bool
	}

	/// The reply's own words about what happened, in one line: its `error` or `message`, taken from
	/// the JSON (inside MCP's text items too). JSON at the end of that text gives its own words in
	/// turn: "HTTP 403: {\"error\":\"FORBIDDEN: …\"}" reads "HTTP 403: FORBIDDEN: …". Shown as the
	/// server wrote it, never as a verdict: only `isError` says a call failed.
	static func gist(_ text: String) -> Gist? {
		// Asked on every redraw of a call: worked out once per reply ("" for none).
		let key = "gist\u{0}\(text)" as NSString
		if let known = cache.object(forKey: key) as String? {
			return known.isEmpty ? nil : Gist(text: String(known.dropFirst()), error: known.hasPrefix("!"))
		}
		let found = findGist(text)
		cache.setObject((found.map { ($0.error ? "!" : "-") + $0.text } ?? "") as NSString, forKey: key)
		return found
	}

	private static func findGist(_ text: String) -> Gist? {
		guard text.utf8.count <= 256 * 1024 else { return nil }
		guard let parsed = json(text) ?? json(afterLeadingWords: text) else { return nil }
		// MCP content items: the text of the first one that is JSON.
		var object = parsed
		let items = (parsed as? [Any]) ?? ((parsed as? [String: Any])?["content"] as? [Any])
		let texts = items?.compactMap { ($0 as? [String: Any])?["text"] as? String } ?? []
		if let items, !items.isEmpty, texts.count == items.count {
			guard let inner = texts.lazy.compactMap(embedded).first else { return nil }
			object = inner
		}
		object = unpacked(object)
		guard let found = gist(in: object, depth: 0) else { return nil }
		let line = found.text.split(whereSeparator: \.isNewline).joined(separator: " ")
		return Gist(text: line.count > 300 ? String(line.prefix(300)) + "…" : line, error: found.error)
	}

	private static func json(_ text: String) -> Any? {
		text.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0, options: [.fragmentsAllowed]) }
	}

	/// JSON after a line of words, as a script's output comes ("Script completed in 1.1s · 2 calls…").
	private static func json(afterLeadingWords text: String) -> Any? {
		guard let start = text.range(of: "\n[") ?? text.range(of: "\n{") else { return nil }
		return json(String(text[text.index(after: start.lowerBound)...]))
	}

	private static func gist(in value: Any, depth: Int) -> Gist? {
		guard depth < 4 else { return nil }
		// A list (a script returning each reply): the words they all share, or else the first error,
		// so a run whose replies all say "Forbidden" says so.
		if let array = value as? [Any] {
			let found = array.prefix(50).compactMap { gist(in: $0, depth: depth + 1) }
			if let first = found.first, found.count == array.count, found.allSatisfy({ $0.text == first.text }) {
				return Gist(text: first.text, error: found.contains(where: \.error))
			}
			return found.first(where: \.error)
		}
		guard let object = value as? [String: Any] else { return nil }
		let status = (object["status"] as? String).map { errorStatuses.contains($0.lowercased()) } ?? false
		let flagged = status || (object["ok"] as? Bool) == false || (object["success"] as? Bool) == false
		for key in gistKeys {
			if let words = object[key] as? String {
				let trimmed = words.trimmingCharacters(in: .whitespacesAndNewlines)
				if !trimmed.isEmpty {
					let refined = refined(trimmed, depth: depth)
					return Gist(text: refined.text, error: flagged || errorKeys.contains(key) || refined.error)
				}
			} else if let inner = object[key], let found = gist(in: inner, depth: depth + 1) {
				return Gist(text: found.text, error: found.error || flagged || errorKeys.contains(key))
			}
		}
		// One level down, for replies that wrap everything ({"result": {"message": …}}).
		for key in object.keys.sorted() {
			if let inner = object[key], inner is [String: Any], let found = gist(in: inner, depth: depth + 1) { return found }
		}
		return nil
	}

	/// Words that end in JSON: the words before it, then that JSON's own words.
	private static func refined(_ words: String, depth: Int) -> Gist {
		guard let brace = words.firstIndex(of: "{"), brace != words.startIndex,
		      let inner = embedded(String(words[brace...])),
		      let found = gist(in: inner, depth: depth + 1)
		else { return Gist(text: words, error: false) }
		let before = words[..<brace].trimmingCharacters(in: .whitespaces)
		let lead = before.hasSuffix(":") ? String(before.dropLast()) : before
		return Gist(text: lead.isEmpty ? found.text : "\(lead): \(found.text)", error: found.error)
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
