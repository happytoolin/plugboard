import SwiftUI

/// Activity: every run on a timeline, by day and by agent session. A run
/// opens beside the timeline, which narrows to a list: its calls on a time line, its script, and its
/// output. Up and Down move through the runs; Escape closes the run.
struct ActivityView: View {
	@Environment(Store.self) private var store
	@State private var selected: String?
	@State private var filter = ActivityFilter()
	@State private var openBursts: Set<String> = []
	/// Where the clicked run sat in the list, so it stays there while the layout changes around it.
	@State private var keep: UnitPoint?
	@State private var spots = RowSpots()
	@FocusState private var focused: Bool

	var body: some View {
		let runs = store.allRuns
		let shown = runs.filter { filter.matches($0, serverOf: serverOf) }
		let days = Timeline.build(shown)
		let run = selected.flatMap { id in runs.first { $0.id == id } }
		Group {
			if runs.isEmpty && store.running.isEmpty {
				let connected = store.agents.contains { $0.connected }
				ContentUnavailableView {
					Label("No completed runs yet", systemImage: "waveform.path.ecg")
				} description: {
					Text(connected ? "Paste a question into your agent. What it runs appears here." : "Connect an agent, then ask it to use a tool through Plugboard.")
				} actions: {
					if connected {
						CopyQuestion(question: SetupSteps.question(for: store.servers))
					} else {
						Button("Connect an Agent") { store.go(to: Place(page: .agents)) }.buttonStyle(.borderedProminent)
					}
				}
			} else {
				HStack(spacing: 0) {
					ActivityFeed(runs: runs, days: days, compact: run != nil, selected: $selected, filter: $filter, openBursts: $openBursts, keep: keep, spots: spots) { select($0) }
						.frame(width: run == nil ? nil : 260)
					if let run {
						// One container for any run, so only opening and closing slide it in and out.
						HStack(spacing: 0) {
							Divider()
							RunInspector(run: run) { close() }
								.id(run.id)
								.frame(maxWidth: .infinity)
						}
						.transition(.move(edge: .trailing).combined(with: .opacity))
					}
				}
			}
		}
		.navigationTitle("Activity")
		.focusable()
		.focusEffectDisabled()
		.focused($focused)
		.onKeyPress(.escape) {
			guard selected != nil else { return .ignored }
			close()
			return .handled
		}
		.onKeyPress(.downArrow) { move(1, in: days) }
		.onKeyPress(.upArrow) { move(-1, in: days) }
		.task(id: store.focusedRun) {
			// A link to a run, or a run found by search, opens it.
			guard let id = store.focusedRun else { return }
			store.focusedRun = nil
			reveal(id, in: Timeline.build(store.allRuns))
			keep = nil
			selected = id
		}
		.task(id: store.activityFilter) {
			// Overview's cards open Activity already filtered (failures, one server).
			guard let wanted = store.activityFilter else { return }
			store.activityFilter = nil
			filter = wanted
		}
		.onChange(of: runs.isEmpty, initial: true) { _, empty in
			// PLUGBOARD_EXPAND opens a run with several calls, PLUGBOARD_RUN=<id> that run (for snapshots of the detail).
			let environment = ProcessInfo.processInfo.environment
			if !empty, selected == nil, let id = Gallery.hooks?.run ?? environment["PLUGBOARD_RUN"] {
				selected = id
			} else if !empty, selected == nil, environment["PLUGBOARD_EXPAND"] != nil {
				selected = (runs.first { $0.calls.count > 1 } ?? runs.first)?.id
			}
		}
	}

	private func serverOf(_ tool: String) -> String? {
		store.server(forTool: tool)?.name ?? tool.range(of: "__").map { String(tool[..<$0.lowerBound]) }
	}

	/// A click opens a run, keeping the run where it was in the list. Opening the first one changes
	/// the layout (the list narrows), so that animates; moving between runs is instant.
	private func select(_ id: String) {
		keep = spots.anchor(for: id)
		if selected == nil {
			withAnimation(Motion.standard) { selected = id }
		} else {
			selected = id
		}
		focused = true
	}

	/// Closes the run, keeping it where it was in the list as the layout widens again.
	private func close() {
		keep = selected.flatMap(spots.anchor(for:))
		withAnimation(Motion.standard) { selected = nil }
	}

	/// The next or previous run on the timeline, opening a fold it is in.
	private func move(_ step: Int, in days: [Timeline.Day]) -> KeyPress.Result {
		let order = days.flatMap { $0.sessions.flatMap(\.runs) }.map(\.id)
		guard !order.isEmpty else { return .ignored }
		let next: String
		if let selected, let at = order.firstIndex(of: selected) {
			next = order[min(max(at + step, 0), order.count - 1)]
		} else {
			next = order[0]
		}
		reveal(next, in: days)
		keep = nil
		if selected == nil {
			withAnimation(Motion.standard) { selected = next }
		} else {
			selected = next
		}
		return .handled
	}

	/// Open the fold that holds a run, so the run shows.
	private func reveal(_ id: String, in days: [Timeline.Day]) {
		for session in days.flatMap(\.sessions) {
			for item in session.items where item.runs.count > 1 && item.runs.contains(where: { $0.id == id }) {
				openBursts.insert(item.id)
			}
		}
	}
}

/// The filters and the timeline. Narrow (`compact`) beside an open run: two lines a run.
private struct ActivityFeed: View {
	@Environment(Store.self) private var store
	let runs: [Execution]
	let days: [Timeline.Day]
	let compact: Bool
	@Binding var selected: String?
	@Binding var filter: ActivityFilter
	@Binding var openBursts: Set<String>
	/// Where to hold the run being opened or closed in the visible list; nil scrolls only as needed.
	let keep: UnitPoint?
	let spots: RowSpots
	let open: (String) -> Void

	var body: some View {
		ScrollViewReader { proxy in
			ScrollView {
				LazyVStack(alignment: .leading, spacing: 0) {
					RunningStrip()
					FilterBar(runs: runs, filter: $filter, compact: compact).padding(.top, compact ? 10 : 14)
					if days.isEmpty && !filter.isEmpty {
						ContentUnavailableView {
							Label("No matching completed runs", systemImage: "line.3.horizontal.decrease.circle")
						} description: {
							Text(filter.summary(in: store))
						} actions: {
							Button("Clear Filters") { filter = ActivityFilter() }
						}
						.frame(maxWidth: .infinity).padding(.vertical, 50)
					}
					ForEach(days) { day in
						RowsSection(title: day.title) {
							ForEach(day.sessions) { session in
								if session.runs.count > 1 { SessionHeader(session: session) }
								ForEach(session.items) { item in rows(item, single: session.runs.count == 1) }
							}
						}
					}
					if store.activity.count >= 50 && store.hasOlderActivity {
						Button("Show older runs") { Task { await store.loadOlderActivity() } }
							.buttonStyle(.link)
							.frame(maxWidth: .infinity)
							.padding(.vertical, 16)
					}
				}
				.padding(.horizontal, compact ? 10 : 20)
				.padding(.bottom, 20)
			}
			.coordinateSpace(.named(RowSpots.space))
			.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { spots.height = $0 }
			.blurUnderToolbar()
			.background(Color(nsColor: .controlBackgroundColor))
			// A click keeps the run where it was while the layout changes around it; keys keep the
			// selection in view, scrolling no more than needed.
			.onChange(of: selected) { old, id in
				guard let target = id ?? old else { return }
				if let keep {
					// Opening or closing moves everything: the scroll goes with it, in step.
					if old == nil || id == nil {
						withAnimation(Motion.standard) { proxy.scrollTo(target, anchor: keep) }
					} else {
						proxy.scrollTo(target, anchor: keep)
					}
				} else if id != nil {
					withAnimation(Motion.standard) { proxy.scrollTo(target) }
				}
			}
		}
	}

	@ViewBuilder private func rows(_ item: Timeline.Item, single: Bool) -> some View {
		switch item {
		case let .run(run):
			RunLine(run: run, compact: compact, selected: selected == run.id, single: single) { open(run.id) }.id(run.id).spot(run.id, in: spots)
		case let .burst(runs):
			let isOpen = openBursts.contains(item.id)
			BurstLine(runs: runs, compact: compact, open: isOpen) {
				withAnimation(Motion.standard) {
					if isOpen { openBursts.remove(item.id) } else { openBursts.insert(item.id) }
				}
			}
			if isOpen {
				ForEach(runs) { run in
					RunLine(run: run, compact: compact, selected: selected == run.id, nested: true) { open(run.id) }.id(run.id).spot(run.id, in: spots)
				}
			}
		}
	}
}

/// Where each run on screen sits in the visible list, kept without redrawing anything as the list
/// scrolls: read only when a run opens or closes.
final class RowSpots {
	static let space = "activity-feed"
	var middles: [String: CGFloat] = [:]
	var height: CGFloat = 0

	/// The run's place in the visible list, as a scroll anchor; nil when it is out of view.
	func anchor(for id: String) -> UnitPoint? {
		guard let y = middles[id], height > 0, y >= 0, y <= height else { return nil }
		return UnitPoint(x: 0.5, y: y / height)
	}
}

private extension View {
	func spot(_ id: String, in spots: RowSpots) -> some View {
		onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(RowSpots.space)).midY } action: { spots.middles[id] = $0 }
	}
}

private extension ActivityFilter {
	@MainActor func summary(in store: Store) -> String {
		[failedOnly ? "Failed" : nil, agent.map { AgentIcon.name($0, in: store) },
		 server.map { store.title(of: $0) }].compactMap { $0 }.joined(separator: " · ")
	}
}

/// Show one agent, one server, or failures only.
private struct FilterBar: View {
	@Environment(Store.self) private var store
	let runs: [Execution]
	@Binding var filter: ActivityFilter

	let compact: Bool

	var body: some View {
		if compact {
			Menu {
				Button("Clear Filters") { filter = ActivityFilter() }.disabled(filter.isEmpty)
				Toggle("Failed", isOn: $filter.failedOnly)
				Picker("Agent", selection: $filter.agent) {
					Text("All Agents").tag(nil as String?)
					ForEach(agents, id: \.self) { Text(AgentIcon.name($0, in: store)).tag(Optional($0)) }
				}
				Picker("Server", selection: $filter.server) {
					Text("All Servers").tag(nil as String?)
					ForEach(servers, id: \.self) { Text(store.title(of: $0)).tag(Optional($0)) }
				}
			} label: {
				Label(filter.isEmpty ? "All Runs" : filter.summary(in: store), systemImage: "line.3.horizontal.decrease.circle")
			}
		} else {
			pills
		}
	}

	private var pills: some View {
		ScrollView(.horizontal, showsIndicators: false) {
			HStack(spacing: 6) {
				Pill(text: "All", on: filter.isEmpty) { filter = ActivityFilter() }
				Pill(text: "Failed", symbol: "xmark.octagon", on: filter.failedOnly) { filter.failedOnly.toggle() }
				Divider().frame(height: 14)
				ForEach(agents, id: \.self) { agent in
					Pill(text: AgentIcon.name(agent, in: store), agent: agent, on: filter.agent == agent) { filter.agent = filter.agent == agent ? nil : agent }
				}
				if !servers.isEmpty { Divider().frame(height: 14) }
				ForEach(servers, id: \.self) { server in
					Pill(text: store.title(of: server), server: server, on: filter.server == server) { filter.server = filter.server == server ? nil : server }
				}
			}
			.padding(.vertical, 2)
		}
	}

	/// The agents in the runs, busiest first.
	private var agents: [String] {
		including(filter.agent, in: ranked(runs.map(\.client)))
	}

	/// The servers the runs called, most runs first, at most six.
	private var servers: [String] {
		let names = runs.flatMap { run in Set(run.callGroups.compactMap { store.server(forTool: $0.tool)?.name }) }
		return including(filter.server, in: Array(ranked(names).prefix(6)))
	}

	private func including(_ selected: String?, in names: [String]) -> [String] {
		guard let selected, !names.contains(selected) else { return names }
		return [selected] + names
	}

	private func ranked(_ names: [String]) -> [String] {
		var counts: [String: Int] = [:]
		for name in names { counts[name, default: 0] += 1 }
		return counts.sorted { $0.value != $1.value ? $0.value > $1.value : $0.key < $1.key }.map(\.key)
	}
}

private struct Pill: View {
	@Environment(Store.self) private var store
	let text: String
	var symbol: String?
	var server: String?
	var agent: String?
	let on: Bool
	let action: () -> Void

	var body: some View {
		Button(action: action) {
			HStack(spacing: 4) {
				if let server { ServerIcon(name: server, kind: store.server(named: server)?.kind ?? "http", size: 13) }
				if let agent { AgentIcon(id: agent, size: 13) }
				if let symbol { Image(systemName: symbol) }
				Text(text).lineLimit(1)
			}
			.font(.caption)
			.padding(.horizontal, 9)
			.padding(.vertical, 4)
			.foregroundStyle(on ? Color.white : Color.primary)
			.background(on ? Color.accentColor : Color.primary.opacity(0.06), in: Capsule())
			.contentShape(Capsule())
			.fixedSize()
		}
		.buttonStyle(.plain)
	}
}

// MARK: - The timeline

private struct SessionHeader: View {
	@Environment(Store.self) private var store
	let session: Timeline.Session

	var body: some View {
		let start = session.start.formatted(date: .omitted, time: .shortened)
		let end = session.end.formatted(date: .omitted, time: .shortened)
		HStack(spacing: 5) {
			AgentIcon(id: session.client, size: 15)
			Text(AgentIcon.name(session.client, in: store)).fontWeight(.semibold)
			Text("· \(start == end ? start : "\(start) – \(end)") · \(plural(session.runs.count, "run"))").foregroundStyle(.secondary)
		}
		.font(.caption)
		.lineLimit(1)
		.padding(.horizontal, 8)
		.padding(.top, 8)
		.padding(.bottom, 3)
	}
}

/// Red: it failed. Amber: a call failed, or a reply says something went wrong. Green: all went through.
private struct StatusDot: View {
	let ok: Bool
	let failedCalls: Int
	var mentionsError = false

	var body: some View {
		Circle()
			.fill(!ok ? Color.red : failedCalls > 0 || mentionsError ? .orange : .green)
			.frame(width: 7, height: 7)
	}
}

extension Execution {
	/// The servers a run called, by their names for showing, in order of use.
	@MainActor func servers(in store: Store) -> [String] {
		var names: [String] = []
		for group in callGroups {
			let name = store.server(forTool: group.tool)?.displayName ?? store.title(of: group.tool.components(separatedBy: "__").first ?? group.tool)
			if !names.contains(name) { names.append(name) }
		}
		return names
	}

	/// The line under the run: `timelineDetail`, or else the servers it used.
	@MainActor func detailLine(in store: Store) -> String? {
		if let timelineDetail { return timelineDetail }
		let servers = servers(in: store)
		return servers.isEmpty ? (callGroups.isEmpty ? summary : nil) : servers.joined(separator: ", ")
	}

	var detailColor: Color { !ok || failedCalls > 0 ? Color.red.opacity(0.85) : mentionsError ? .orange : .secondary }
}

/// The server of a run's first call, or braces for a script that called nothing.
private struct RunIcon: View {
	@Environment(Store.self) private var store
	let run: Execution

	var body: some View {
		if let tool = run.callGroups.first?.tool, let server = store.server(forTool: tool) {
			ServerIcon(name: server.name, kind: server.kind, size: 16)
		} else {
			Image(systemName: "curlybraces").font(.caption).foregroundStyle(.secondary).frame(width: 16, height: 16)
		}
	}
}

/// One run on the timeline: wide, one line with time and duration in columns; narrow, two lines.
private struct RunLine: View {
	@Environment(Store.self) private var store
	let run: Execution
	let compact: Bool
	let selected: Bool
	var single = false
	var nested = false
	let open: () -> Void

	var body: some View {
		Button(action: open) {
			Group {
				if compact { narrow } else { wide }
			}
			.padding(.vertical, compact ? 6 : 7)
			.padding(.horizontal, 8)
			.background(selected ? Color.accentColor.opacity(0.18) : .clear, in: RoundedRectangle(cornerRadius: 7))
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.padding(.leading, nested ? 22 : 0)
		// The steps load while the pointer rests on the run, so they are there when it opens.
		.onHover { inside in
			if inside, let trace = run.traceId { Task { await store.loadTrace(trace) } }
		}
		.contextMenu { RunMenu(run: run) }
	}

	/// Always what was used, so the column means one thing; who ran it is said in words.
	private var icon: some View { RunIcon(run: run) }

	private var wide: some View {
		HStack(spacing: 10) {
			Text(run.date.formatted(date: .omitted, time: .shortened))
				.font(.callout.monospacedDigit())
				.foregroundStyle(.secondary)
				.frame(width: 64, alignment: .leading)
			StatusDot(ok: run.ok, failedCalls: run.failedCalls, mentionsError: run.mentionsError)
			icon
			Text(run.headline).fontWeight(.medium).lineLimit(1).layoutPriority(1)
			if let detail = run.detailLine(in: store) {
				Text(detail).foregroundStyle(run.detailColor).lineLimit(1)
			}
			Spacer(minLength: 8)
			if single {
				HStack(spacing: 5) {
					AgentIcon(id: run.client, size: 14)
					Text(AgentIcon.name(run.client, in: store)).foregroundStyle(.secondary)
				}
				.lineLimit(1).fixedSize()
			}
			Text(formatMicroseconds(run.durationMs * 1000))
				.font(.callout.monospacedDigit())
				.foregroundStyle(Color.secondary)
				.frame(width: 64, alignment: .trailing)
		}
		.font(.callout)
	}

	private var narrow: some View {
		HStack(alignment: .firstTextBaseline, spacing: 8) {
			StatusDot(ok: run.ok, failedCalls: run.failedCalls, mentionsError: run.mentionsError).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
			VStack(alignment: .leading, spacing: 2) {
				HStack(alignment: .firstTextBaseline, spacing: 6) {
					icon.alignmentGuide(.firstTextBaseline) { $0[.bottom] - 3 }
					Text(run.headline).fontWeight(.medium).lineLimit(1)
					Spacer(minLength: 4)
					Text(run.date.formatted(date: .omitted, time: .shortened)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
				}
				Text([single ? AgentIcon.name(run.client, in: store) : nil, formatMicroseconds(run.durationMs * 1000), run.detailLine(in: store)].compactMap { $0 }.joined(separator: " · "))
					.font(.caption)
					.foregroundStyle(run.detailColor)
					.lineLimit(1)
			}
		}
		.font(.callout)
	}
}

/// Runs in a row that called the same tools, folded into one line; a click lists them.
private struct BurstLine: View {
	let runs: [Execution]
	let compact: Bool
	let open: Bool
	let toggle: () -> Void

	var body: some View {
		let first = runs[0]
		let failed = runs.filter { !$0.ok || $0.failedCalls > 0 }.count
		let total = runs.reduce(0) { $0 + $1.durationMs } * 1000
		let calls = runs.reduce(0) { $0 + $1.calls.count }
		Button(action: toggle) {
			HStack(spacing: compact ? 8 : 10) {
				if !compact {
					Text(first.date.formatted(date: .omitted, time: .shortened))
						.font(.callout.monospacedDigit())
						.foregroundStyle(.secondary)
						.frame(width: 64, alignment: .leading)
				}
				StatusDot(ok: failed == 0, failedCalls: 0, mentionsError: runs.contains(where: \.mentionsError))
				RunIcon(run: first)
				Text(first.toolsHeadline).fontWeight(.medium).lineLimit(1).layoutPriority(1)
				HStack(spacing: 3) {
					Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).rotationEffect(.degrees(open ? 90 : 0))
					// The calls too, when some runs made more than one and there is room: "2 runs · 5 calls".
					Text(calls > runs.count && !compact ? "\(runs.count) runs · \(calls) calls" : "\(runs.count) runs")
				}
				.font(.caption)
				.padding(.horizontal, 7)
				.padding(.vertical, 2)
				.background(Color.primary.opacity(0.07), in: Capsule())
				.fixedSize()
				if failed > 0 { Text("\(failed) failed").font(.caption).foregroundStyle(.red).fixedSize() }
				Spacer(minLength: 8)
				Text(formatMicroseconds(total))
					.font(.callout.monospacedDigit())
					.foregroundStyle(.secondary)
					.lineLimit(1)
					.fixedSize()
					.frame(minWidth: compact ? nil : 64, alignment: .trailing)
			}
			.font(.callout)
			.padding(.vertical, compact ? 6 : 7)
			.padding(.horizontal, 8)
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help(open ? "Fold these runs" : "List these runs")
	}
}

private struct RunMenu: View {
	let run: Execution

	var body: some View {
		Button("Copy Link") { copy(Route.activity(run.id).url.absoluteString) }
		if let trace = run.traceId { Button("Copy “plug trace show \(trace.prefix(8))”") { copy("plug trace show \(trace.prefix(8))") } }
		Button(run.kind == "call" ? "Copy Call" : "Copy Script") { copy(run.code) }
	}
}

// MARK: - One run

/// A run opened beside the timeline: its trace (what it called, on a time line), then its script
/// and its output.
struct RunInspector: View {
	@Environment(Store.self) private var store
	let run: Execution
	let close: () -> Void

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: 16) {
				header
				if let error = run.error {
					Label(shortened(error, to: 2_000), systemImage: "xmark.octagon.fill")
						.font(.callout)
						.foregroundStyle(.red)
						.textSelection(.enabled)
						.padding(10)
						.frame(maxWidth: .infinity, alignment: .leading)
						.background(.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
					if run.failedCalls == 0, !run.calls.isEmpty {
						Text(run.calls.count == 1 ? "Its call went through. The script itself failed." : "Its \(run.calls.count) calls went through. The script itself failed.").font(.callout).foregroundStyle(.secondary)
					}
				}
				calls
				if let output = run.outputPreview, !output.isEmpty {
					if let gist = run.outputGist { ReplyGist(gist: gist) }
					Collapsible("Output", detail: plural(output.count, "character")) {
						CodeBlock(text: PrettyJSON.readable(output))
					}
				}
				Collapsible(run.kind == "call" ? "Call" : "Script", detail: run.kind == "call" ? nil : plural(run.lines, "line"), open: run.lines <= 40) {
					CodeBlock(text: run.kind == "call" ? PrettyJSON.call(run.code) : run.code, language: .javascript, maxHeight: 420)
				}
			}
			.padding(20)
			.frame(maxWidth: .infinity, alignment: .leading)
		}
		.blurUnderToolbar()
		.background(Color(nsColor: .controlBackgroundColor))
		.task { if let trace = run.traceId { await store.loadTrace(trace) } }
	}

	private var status: (String, Color) {
		if !run.ok { return ("xmark.octagon.fill", .red) }
		if run.failedCalls > 0 || run.mentionsError { return ("exclamationmark.triangle.fill", .orange) }
		return ("checkmark.circle.fill", .green)
	}

	private var header: some View {
		HStack(alignment: .top, spacing: 12) {
			Image(systemName: status.0).font(.title2).foregroundStyle(status.1)
			VStack(alignment: .leading, spacing: 6) {
				Text(run.headline).font(.title3.weight(.semibold)).lineLimit(3).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
				let client = Text(AgentIcon.name(run.client, in: store)).foregroundStyle(.purple)
				let duration = Text(formatMicroseconds(run.durationMs * 1000)).foregroundStyle(Color.secondary)
				let failed = run.failedCalls > 0 ? Text(" · \(run.failedCalls) failed").foregroundStyle(.red) : Text("")
				let servers = run.servers(in: store)
				let used = servers.isEmpty ? "" : " · \(servers.joined(separator: ", "))"
				Text("\(client)\(used) · \(run.date.formatted(date: .abbreviated, time: .shortened)) · \(duration) · \(plural(run.calls.count, "call"))\(failed)")
					.font(.caption)
					.foregroundStyle(.secondary)
					.fixedSize(horizontal: false, vertical: true)
				// Tokens saved: what the servers sent that the agent never read. Shown only when there were some.
				if let footprint = run.footprint, footprint.sent > footprint.read {
					HStack(spacing: 10) {
						SavingsBar(sent: footprint.sent, read: footprint.read).frame(maxWidth: 120)
						(Text("\(tokens(footprint.sent - footprint.read)) tokens saved").foregroundStyle(.green).bold() + Text(" · the agent read \(bytes(footprint.read)) of \(bytes(footprint.sent))").foregroundStyle(.secondary))
							.font(.caption)
					}
					.padding(.top, 2)
					.help("The servers sent \(bytes(footprint.sent)); the agent read \(bytes(footprint.read)) of the script's result")
				}
			}
			Spacer(minLength: 8)
			Menu {
				RunMenu(run: run)
			} label: {
				Image(systemName: "ellipsis.circle")
			}
			.menuStyle(.borderlessButton)
			.menuIndicator(.hidden)
			.fixedSize()
			Button(action: close) {
				Image(systemName: "xmark")
			}
			.buttonStyle(.borderless)
			.help("Close (Escape)")
		}
	}

	@ViewBuilder private var calls: some View {
		if let traceId = run.traceId, let trace = store.traces[traceId] {
			TraceView(trace: trace).id(traceId)
		} else if run.traceId != nil || !run.calls.isEmpty {
			VStack(alignment: .leading, spacing: 10) {
				HStack {
					Text("Calls").font(.headline)
					if let id = run.traceId, store.traceErrors[id] == nil {
						ProgressView().controlSize(.small)
						Text("Loading trace…").font(.callout).foregroundStyle(.secondary)
					}
				}
				ForEach(Array(run.calls.prefix(300).enumerated()), id: \.offset) { _, call in
					HStack {
						Image(systemName: call.ok ? "checkmark.circle" : "xmark.circle.fill")
							.foregroundStyle(call.ok ? Color.secondary : .red)
							.accessibilityLabel(call.ok ? "Succeeded" : "Failed")
						if let server = store.server(forTool: call.id) {
							Text(server.displayName).foregroundStyle(.secondary)
						}
						Text(Readable.tool(call.id)).help(call.id)
						Spacer()
						Text(formatMicroseconds(call.ms * 1000)).monospacedDigit().foregroundStyle(.secondary)
					}
					.font(.callout)
					.frame(minHeight: 27)
				}
				if let id = run.traceId, let error = store.traceErrors[id] {
					if let notice = TraceNotice.message(for: error) {
						Label(notice, systemImage: "info.circle").font(.callout).foregroundStyle(.secondary).help(error)
					} else {
						LoadFailure(title: "Couldn’t load the trace", detail: error) { await store.retryTrace(id) }
					}
				}
			}
		}
	}
}
