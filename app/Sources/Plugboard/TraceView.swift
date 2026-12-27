import SwiftUI

/// What a run called, as steps on a line, in order: each call a card with its server's icon, its
/// name in words, and how long it took. A card opens to what was sent (as labelled fields) and what
/// came back (the reply's own words first, the full reply under them). A call that failed opens by
/// itself, since why it failed is what you came for. The plumbing (the agent bridge, the HTTP and MCP
/// requests, the script around the calls) stays hidden until asked for, in the menu.
struct TraceView: View {
	let trace: Trace
	@State private var plumbing = false
	@State private var tree: TraceTree?
	@State private var collapsed: Set<String> = []
	@State private var opened: Set<String> = []
	/// For each call, the argument that tells it apart from the calls of the same tool beside it.
	@State private var telling: [String: String] = [:]

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			header
			if let tree {
				steps(tree)
			} else {
				ProgressView().controlSize(.small)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.task(id: plumbing) { build() }
	}

	private func build() {
		let built = TraceTree(trace: trace, showAll: plumbing)
		tree = built
		telling = Self.tellingFields(built.allNodes)
		var first = built.allNodes.first { $0.span.failed && $0.span.server != nil }
		// PLUGBOARD_EXPAND=2 opens the first call (for snapshots of a call's detail).
		if first == nil, ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] == "2" {
			first = built.allNodes.first { $0.span.server != nil }
		}
		if let first, opened.isEmpty { opened.insert(first.span.id) }
	}

	private var header: some View {
		let calls = tree?.shown.map(\.node.span).filter { $0.server != nil } ?? []
		let failed = calls.filter(\.failed).count
		let mentions = calls.filter { !$0.failed && $0.replyGist?.error == true }.count
		return HStack(alignment: .firstTextBaseline, spacing: 8) {
			Text("Calls").font(.headline)
			if tree != nil {
				Text(calls.isEmpty ? "no tool calls" : plural(calls.count, "call")).font(.caption).foregroundStyle(.secondary)
				if failed > 0 { Text("\(failed) failed").font(.caption.weight(.medium)).foregroundStyle(.red) }
				if mentions > 0 {
					Text(mentions == 1 ? "1 reply mentions an error" : "\(mentions) replies mention an error")
						.font(.caption.weight(.medium))
						.foregroundStyle(.orange)
						.help("The server answered, but its reply says something went wrong")
				}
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
			.help("Plumbing shows the agent bridge, the HTTP request, the MCP request, and the script around the calls")
		}
	}

	private struct Step: Identifiable {
		let line: TraceLine
		let depth: Int
		var id: String { line.id }
	}

	/// The lines as steps. Without the plumbing, the script every call sits in is left out and its
	/// calls move up a level: it is the run itself, shown above.
	private func stepsOf(_ tree: TraceTree) -> [Step] {
		let lines = tree.lines(collapsed: collapsed, opened: [])
		let dropScript = !plumbing && tree.roots.count == 1 && {
			if case let .span(root) = tree.roots[0] { return root.span.name == "codemode execute" }
			return false
		}()
		return lines.compactMap { line in
			if dropScript, line.depth == 0, case .span = line.content { return nil }
			return Step(line: line, depth: dropScript ? max(0, line.depth - 1) : line.depth)
		}
	}

	@ViewBuilder private func steps(_ tree: TraceTree) -> some View {
		let steps = stepsOf(tree)
		if steps.isEmpty {
			Text("The run called no tools.").font(.callout).foregroundStyle(.secondary)
		} else {
			LazyVStack(alignment: .leading, spacing: 0) {
				ForEach(steps) { step in
					switch step.line.content {
					case let .span(node):
						let id = node.span.id
						StepCard(
							node: node,
							start: tree.start,
							opened: opened.contains(id),
							collapsed: collapsed.contains(id),
							telling: telling[id],
							toggle: { toggle(id, $opened) },
							toggleChildren: { toggle(id, $collapsed) }
						)
						.padding(.leading, StepCard.indent(step.depth))
					case let .more(count, sample, durations):
						HStack(spacing: 6) {
							Image(systemName: "ellipsis").foregroundStyle(.tertiary)
							Text("\(count.formatted()) more \(sample.title)").foregroundStyle(.secondary).lineLimit(1)
							if sample.failed { Text("same error").foregroundStyle(.red) }
							if let low = durations.min(), let high = durations.max() {
								Text("\(formatMicroseconds(low))–\(formatMicroseconds(high))").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
							}
						}
						.font(.callout)
						.padding(.leading, StepCard.indent(step.depth) + 22)
						.padding(.vertical, 6)
					case .detail:
						EmptyView()
					}
				}
			}
		}
	}

	/// Calls of one tool side by side (under the same parent) mostly share their arguments: five log
	/// searches in one project differ only in the query. The first argument whose values differ is the
	/// one worth showing on each closed card.
	nonisolated static func tellingFields(_ nodes: [SpanNode]) -> [String: String] {
		var groups: [String: [Trace.Span]] = [:]
		for node in nodes where node.span.server != nil {
			groups["\(node.span.parent_span_id ?? "")\u{0}\(node.span.name)", default: []].append(node.span)
		}
		var telling: [String: String] = [:]
		for spans in groups.values where spans.count > 1 {
			let fields = spans.map { span in span.attributes?["gen_ai.tool.call.arguments"]?.string.flatMap(Readable.fields) ?? [] }
			guard let labels = fields.first?.map(\.label) else { continue }
			let differing = labels.first { label in
				Set(fields.map { $0.first { $0.label == label }?.value ?? "" }).count > 1
			}
			guard let differing else { continue }
			for span in spans { telling[span.span_id] = differing }
		}
		return telling
	}

	private func toggle(_ id: String, _ set: Binding<Set<String>>) {
		withAnimation(Motion.standard) {
			if set.wrappedValue.contains(id) { set.wrappedValue.remove(id) } else { set.wrappedValue.insert(id) }
		}
	}
}

extension Trace.Span {
	/// The tool's reply, as recorded.
	var reply: String? { attributes?["gen_ai.tool.call.result"]?.string }
	/// What the reply says about itself (see `PrettyJSON.gist`).
	var replyGist: PrettyJSON.Gist? { reply.flatMap(PrettyJSON.gist) }
	/// A call by its tool's name in words; Plumbing's own spans by their names.
	var title: String { server != nil ? Readable.tool(operation) : operation }
	/// The size of the server's reply, in bytes.
	var replyBytes: Double? { attributes?["plugboard.tool.result_bytes"]?.string.flatMap(Double.init) }
	/// How long the call waited for the user's approval, in milliseconds.
	var approvalWaitMs: Double? { attributes?["plugboard.approval.wait_ms"]?.string.flatMap(Double.init) }
}

// MARK: - One step

/// One call as a card on the line of steps: a dot for how it went, its server's icon, its name in
/// words, a hint of what it was about, and how long it took. A click opens it.
private struct StepCard: View {
	@Environment(Store.self) private var store
	let node: SpanNode
	let start: Double
	let opened: Bool
	let collapsed: Bool
	/// The argument that tells this call apart from its neighbours (see `TraceView.tellingFields`).
	let telling: String?
	let toggle: () -> Void
	let toggleChildren: () -> Void
	@State private var hovering = false

	static func indent(_ depth: Int) -> CGFloat { CGFloat(min(depth, 8)) * 18 }

	private var span: Trace.Span { node.span }

	var body: some View {
		let gist = span.replyGist
		HStack(alignment: .top, spacing: 10) {
			rail(gist)
			VStack(alignment: .leading, spacing: 10) {
				Button(action: toggle) { row(gist) }
					.buttonStyle(.plain)
					.help(opened ? "Close" : "Show what was sent and what came back")
				if opened {
					StepDetail(node: node, start: start, gist: gist)
				}
			}
			.padding(.horizontal, 10)
			.padding(.vertical, 8)
			.background(opened ? Color.primary.opacity(0.045) : hovering ? Color.primary.opacity(0.03) : .clear, in: RoundedRectangle(cornerRadius: 8))
			.overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.primary.opacity(0.09)))
			.onHover { hovering = $0 }
			.contextMenu {
				Button(opened ? "Close" : "Open", action: toggle)
				if let reply = span.reply { Button("Copy Reply") { copy(reply) } }
				if let arguments = span.attributes?["gen_ai.tool.call.arguments"]?.string { Button("Copy Arguments") { copy(arguments) } }
				Button("Copy Span ID") { copy(span.span_id) }
			}
		}
		.padding(.bottom, 6)
	}

	/// The line the steps hang on, with this step's dot.
	private func rail(_ gist: PrettyJSON.Gist?) -> some View {
		ZStack(alignment: .top) {
			Rectangle().fill(Color.primary.opacity(0.12)).frame(width: 1.5).padding(.bottom, -6)
			Circle()
				.fill(color(gist))
				.frame(width: 9, height: 9)
				.overlay(Circle().strokeBorder(Color(nsColor: .controlBackgroundColor), lineWidth: 2))
				.padding(.top, 12)
		}
		.frame(width: 10)
		.frame(maxHeight: .infinity, alignment: .top)
	}

	private func color(_ gist: PrettyJSON.Gist?) -> Color {
		if span.failed { return .red }
		if span.open { return .blue }
		if gist?.error == true { return .orange }
		return span.server != nil ? .green : .gray
	}

	private func row(_ gist: PrettyJSON.Gist?) -> some View {
		HStack(spacing: 8) {
			SpanIcon(span: span)
			Text(span.title).fontWeight(.medium).lineLimit(1).layoutPriority(1)
			if opened, let server = span.server {
				Text(store.title(of: server))
					.font(.caption)
					.padding(.horizontal, 7)
					.padding(.vertical, 1)
					.background(Color.primary.opacity(0.07), in: Capsule())
			} else if let hint = hint(gist) {
				Text(hint.text).foregroundStyle(hint.color)
					.lineLimit((span.approvalWaitMs ?? 0) >= 1000 ? 2 : 1)
					.fixedSize(horizontal: false, vertical: true)
					.help(hint.text)
			}
			Spacer(minLength: 8)
			if node.childCount > 0 {
				Button(action: toggleChildren) {
					HStack(spacing: 3) {
						Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).rotationEffect(.degrees(collapsed ? 0 : 90))
						Text(node.childCount.formatted())
					}
					.font(.caption)
					.foregroundStyle(.secondary)
				}
				.buttonStyle(.plain)
				.help(collapsed ? "Show what it called" : "Hide what it called")
			}
			if let waited = span.approvalWaitMs, waited >= 1000 {
				chip("Waited \(formatMicroseconds(waited * 1000))")
					.help("This call waited for your approval before it ran")
			}
			if let size = span.replyBytes { chip(bytes(size)).help("The size of the server's reply") }
			Text(span.open ? "running…" : formatMicroseconds(span.duration_us ?? 0))
				.font(.callout.monospacedDigit())
				.foregroundStyle(Color.secondary)
		}
		.font(.callout)
		.contentShape(Rectangle())
	}

	private func chip(_ text: String) -> some View {
		Text(text)
			.font(.caption.monospacedDigit())
			.foregroundStyle(.secondary)
			.padding(.horizontal, 7)
			.padding(.vertical, 1)
			.background(Color.primary.opacity(0.07), in: Capsule())
			.fixedSize()
	}

	/// Closed, a hint of the call: why it failed, an error its reply reports, what sets it apart from
	/// the calls beside it, the reply's own words, or what it was asked first.
	private func hint(_ gist: PrettyJSON.Gist?) -> (text: String, color: Color)? {
		if span.failed { return (shortened(span.status_message ?? span.error_type ?? "Failed", to: 160), .red) }
		if let gist, gist.error { return (gist.text, .orange) }
		let fields = span.attributes?["gen_ai.tool.call.arguments"]?.string.flatMap(Readable.fields) ?? []
		if let telling, let field = fields.first(where: { $0.label == telling }) {
			return ("\(field.label): \(shortened(field.value, to: 100))", .secondary)
		}
		if let gist { return ("Result: " + gist.text, .secondary) }
		if let target = span.attributes?["gen_ai.tool.call.arguments"]?.string.flatMap(Readable.callTarget) {
			return (target, .secondary)
		}
		if let first = fields.first { return ("\(first.label): \(shortened(first.value, to: 100))", .secondary) }
		return nil
	}
}

/// A call opened up: why it failed, what was sent, what came back. The rest (times, ids, every
/// attribute, its events) waits under Details.
private struct StepDetail: View {
	let node: SpanNode
	let start: Double
	let gist: PrettyJSON.Gist?
	@State private var fullReply = false
	@State private var details = false

	private var span: Trace.Span { node.span }
	/// Shown above Details, or elsewhere on the page (the script).
	private static let shownElsewhere: Set<String> = ["gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "plugboard.codemode.code"]

	var body: some View {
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
			if let arguments = span.attributes?["gen_ai.tool.call.arguments"]?.string {
				section("Sent")
				sent(arguments)
			}
			if let reply = span.reply {
				section("Reply")
				if let gist {
					ReplyGist(gist: gist)
					DisclosureGroup(isExpanded: $fullReply) {
						CodeBlock(text: PrettyJSON.readable(reply), maxHeight: 260).padding(.top, 4)
					} label: {
						Text("Full reply").font(.caption).foregroundStyle(.secondary)
					}
				} else {
					CodeBlock(text: PrettyJSON.readable(reply), maxHeight: 260)
				}
			}
			DisclosureGroup(isExpanded: $details) {
				detail.padding(.top, 4)
			} label: {
				Text("Details").font(.caption).foregroundStyle(.secondary)
			}
		}
	}

	private func section(_ title: String) -> some View {
		Text(title.uppercased()).font(.caption2.weight(.semibold)).tracking(0.6).foregroundStyle(.secondary)
	}

	/// The arguments as labelled fields; as JSON when they aren't an object of fields.
	@ViewBuilder private func sent(_ arguments: String) -> some View {
		if let fields = Readable.fields(arguments) {
			if fields.isEmpty {
				Text("Nothing").font(.callout).foregroundStyle(.secondary)
			} else {
				Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 4) {
					ForEach(Array(fields.enumerated()), id: \.offset) { _, field in
						GridRow {
							Text(field.label).foregroundStyle(.secondary).lineLimit(1)
							Text(field.value).textSelection(.enabled).lineLimit(8)
						}
					}
				}
				.font(.callout)
			}
		} else {
			CodeBlock(text: PrettyJSON.format(arguments), maxHeight: 160)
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

/// A span's icon: its server's, or what Plugboard was doing.
private struct SpanIcon: View {
	@Environment(Store.self) private var store
	let span: Trace.Span

	var body: some View {
		if let server = span.server {
			ServerIcon(name: server, kind: store.server(named: server)?.kind ?? "http", size: 16)
		} else {
			Image(systemName: span.name == "codemode execute" ? "curlybraces" : span.role == "mcp" ? "arrow.left.arrow.right" : span.kind == 1 ? "arrow.down.circle" : "circle.dotted")
				.font(.caption)
				.foregroundStyle(.secondary)
				.frame(width: 16, height: 16)
		}
	}
}

/// A reply's own words about what happened (`PrettyJSON.gist`). Amber when the reply calls them an
/// error, plain otherwise; never red, since only MCP's `isError` says a call failed.
struct ReplyGist: View {
	let gist: PrettyJSON.Gist

	var body: some View {
		Text(gist.text)
			.font(.callout)
			.textSelection(.enabled)
			.fixedSize(horizontal: false, vertical: true)
			.padding(.vertical, 7)
			.padding(.horizontal, 10)
			.frame(maxWidth: .infinity, alignment: .leading)
			.background(gist.error ? Color.orange.opacity(0.12) : Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
			.overlay(alignment: .leading) {
				UnevenRoundedRectangle(topLeadingRadius: 6, bottomLeadingRadius: 6)
					.fill(gist.error ? Color.orange : Color.secondary.opacity(0.5))
					.frame(width: 3)
			}
			.help(gist.error ? "The server answered, but its reply says something went wrong" : "What the reply itself says")
	}
}
