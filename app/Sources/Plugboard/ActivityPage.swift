import SwiftUI

/// Activity: today at a glance, then every run on a timeline, by day and by agent session. A run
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
			if runs.isEmpty {
				ContentUnavailableView("Nothing has run yet", systemImage: "waveform.path.ecg", description: Text("Runs show here when an agent uses a tool through Plugboard."))
			} else {
				HStack(spacing: 0) {
					ActivityFeed(runs: runs, days: days, compact: run != nil, selected: $selected, filter: $filter, openBursts: $openBursts, keep: keep, spots: spots) { select($0) }
						.frame(width: run == nil ? nil : 300)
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
		.task { await store.loadActivityStats() }
		.onChange(of: runs.isEmpty, initial: true) { _, empty in
			// PLUGBOARD_EXPAND opens a run with several calls (for snapshots of the detail).
			if !empty, selected == nil, ProcessInfo.processInfo.environment["PLUGBOARD_EXPAND"] != nil {
				selected = (runs.first { $0.calls.count > 1 } ?? runs.first)?.id
			}
		}
	}

	private func serverOf(_ tool: String) -> String? {
		store.server(forTool: tool)?.name ?? tool.range(of: "__").map { String(tool[..<$0.lowerBound]) }
	}

	/// A click opens a run, keeping the run where it was in the list. Opening the first one changes
	/// the layout (the cards go, the list narrows), so that animates; moving between runs is instant.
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

/// The cards, the filters, and the timeline. Narrow (`compact`) beside an open run: two lines a run,
/// no cards.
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
					if !compact, let stats = store.activityStats {
						OverviewCards(stats: stats, filter: $filter)
							.padding(.top, 14)
							.transition(.opacity)
					}
					FilterBar(runs: runs, filter: $filter).padding(.top, compact ? 10 : 14)
					if days.isEmpty {
						Text("No runs match.").foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.vertical, 40)
					}
					ForEach(days) { day in
						RowsSection(title: day.title) {
							ForEach(day.sessions) { session in
								SessionHeader(session: session)
								ForEach(session.items) { item in rows(item) }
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

	@ViewBuilder private func rows(_ item: Timeline.Item) -> some View {
		switch item {
		case let .run(run):
			RunLine(run: run, compact: compact, selected: selected == run.id) { open(run.id) }.id(run.id).spot(run.id, in: spots)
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

// MARK: - Overview

/// The last 24 hours in four cards: runs by the hour, failed calls (a click shows only failures),
/// the slowest tool, and the agents at work.
private struct OverviewCards: View {
	@Environment(Store.self) private var store
	let stats: ActivityStats
	@Binding var filter: ActivityFilter

	var body: some View {
		HStack(alignment: .top, spacing: 10) {
			Card(title: "Runs · 24 hours") {
				Text(stats.runs.formatted()).font(.title2.weight(.semibold)).monospacedDigit()
				Sparkline(values: stats.hourly)
			}
			Button {
				filter.failedOnly.toggle()
			} label: {
				Card(title: "Failed calls", on: filter.failedOnly) {
					Text(stats.failedCalls.formatted()).font(.title2.weight(.semibold)).monospacedDigit()
						.foregroundStyle(stats.failedCalls > 0 ? .red : .primary)
					Text("of \(plural(stats.calls, "call"))").font(.caption).foregroundStyle(.secondary)
				}
			}
			.buttonStyle(.plain)
			.help(filter.failedOnly ? "Show every run" : "Show only runs with failures")
			Button {
				if let slowest = stats.slowest, let server = store.server(forTool: slowest.tool)?.name {
					filter.server = filter.server == server ? nil : server
				}
			} label: {
				Card(title: "Slowest tool") {
					if let slowest = stats.slowest {
						Text(toolName(slowest.tool)).font(.headline).lineLimit(2).minimumScaleFactor(0.85)
						Text("\(formatMicroseconds(slowest.avgMs * 1000)) avg · \(plural(slowest.calls, "call"))").font(.caption).foregroundStyle(.secondary).lineLimit(1)
					} else {
						Text("–").font(.title2.weight(.semibold)).foregroundStyle(.secondary)
					}
				}
			}
			.buttonStyle(.plain)
			.help(stats.slowest.map { "\($0.tool): show only runs on its server" } ?? "")
			Card(title: "Agents") {
				Text(stats.agents.count.formatted()).font(.title2.weight(.semibold)).monospacedDigit()
				Text(stats.agents.prefix(3).map(\.client).joined(separator: ", ")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
			}
		}
	}

	private func toolName(_ tool: String) -> String {
		guard let server = store.server(forTool: tool) else { return tool }
		return String(tool.dropFirst(server.toolPrefix.count))
	}
}

private struct Card<Content: View>: View {
	let title: String
	var on = false
	@ViewBuilder let content: () -> Content

	var body: some View {
		VStack(alignment: .leading, spacing: 4) {
			Text(title).font(.caption.weight(.medium)).foregroundStyle(.secondary)
			content()
		}
		.padding(12)
		.frame(maxWidth: .infinity, minHeight: 86, alignment: .topLeading)
		.background(on ? Color.accentColor.opacity(0.14) : Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
		.overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(on ? Color.accentColor.opacity(0.6) : Color.primary.opacity(0.08)))
		.contentShape(RoundedRectangle(cornerRadius: 10))
	}
}

/// Runs per hour as bars, the busiest hour full height.
private struct Sparkline: View {
	let values: [Int]

	var body: some View {
		let top = max(1, values.max() ?? 1)
		HStack(alignment: .bottom, spacing: 2) {
			ForEach(Array(values.enumerated()), id: \.offset) { _, value in
				RoundedRectangle(cornerRadius: 1)
					.fill(value > 0 ? Color.pink.opacity(0.8) : Color.primary.opacity(0.1))
					.frame(maxWidth: 8, minHeight: 2, maxHeight: max(2, 20 * CGFloat(value) / CGFloat(top)))
			}
		}
		.frame(height: 20, alignment: .bottom)
		.help("Runs in each hour of the last 24")
	}
}

/// Show one agent, one server, or failures only.
private struct FilterBar: View {
	@Environment(Store.self) private var store
	let runs: [Execution]
	@Binding var filter: ActivityFilter

	var body: some View {
		ScrollView(.horizontal, showsIndicators: false) {
			HStack(spacing: 6) {
				Pill(text: "All", on: filter.isEmpty) { filter = ActivityFilter() }
				Pill(text: "Failed", symbol: "xmark.octagon", on: filter.failedOnly) { filter.failedOnly.toggle() }
				Divider().frame(height: 14)
				ForEach(agents, id: \.self) { agent in
					Pill(text: agent, symbol: "sparkles", on: filter.agent == agent) { filter.agent = filter.agent == agent ? nil : agent }
				}
				if !servers.isEmpty { Divider().frame(height: 14) }
				ForEach(servers, id: \.self) { server in
					Pill(text: server, server: server, on: filter.server == server) { filter.server = filter.server == server ? nil : server }
				}
			}
			.padding(.vertical, 2)
		}
	}

	/// The agents in the runs, busiest first.
	private var agents: [String] {
		ranked(runs.map(\.client))
	}

	/// The servers the runs called, most runs first, at most six.
	private var servers: [String] {
		let names = runs.flatMap { run in Set(run.callGroups.compactMap { store.server(forTool: $0.tool)?.name }) }
		return Array(ranked(names).prefix(6))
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
	let on: Bool
	let action: () -> Void

	var body: some View {
		Button(action: action) {
			HStack(spacing: 4) {
				if let server { ServerIcon(name: server, kind: store.server(named: server)?.kind ?? "http", size: 13) }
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
	let session: Timeline.Session

	var body: some View {
		let start = session.start.formatted(date: .omitted, time: .shortened)
		let end = session.end.formatted(date: .omitted, time: .shortened)
		HStack(spacing: 5) {
			Image(systemName: "sparkles").foregroundStyle(.purple)
			Text(session.client).fontWeight(.semibold)
			Text("· \(start == end ? start : "\(start) – \(end)") · \(plural(session.runs.count, "run"))").foregroundStyle(.secondary)
		}
		.font(.caption)
		.lineLimit(1)
		.padding(.horizontal, 8)
		.padding(.top, 8)
		.padding(.bottom, 3)
	}
}

/// A run's status as a dot: green, orange when some calls failed, red when it failed.
private struct StatusDot: View {
	let ok: Bool
	let failedCalls: Int

	var body: some View {
		Circle()
			.fill(!ok ? Color.red : failedCalls > 0 ? .orange : .green)
			.frame(width: 7, height: 7)
	}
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
	var nested = false
	let open: () -> Void

	private var failed: Bool { !run.ok || run.failedCalls > 0 }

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

	private var wide: some View {
		HStack(spacing: 10) {
			Text(run.date.formatted(date: .omitted, time: .shortened))
				.font(.callout.monospacedDigit())
				.foregroundStyle(.secondary)
				.frame(width: 64, alignment: .leading)
			StatusDot(ok: run.ok, failedCalls: run.failedCalls)
			RunIcon(run: run)
			Text(run.headline).fontWeight(.medium).lineLimit(1).layoutPriority(1)
			if let detail = run.timelineDetail {
				Text(detail).foregroundStyle(failed ? Color.red.opacity(0.85) : .secondary).lineLimit(1)
			}
			Spacer(minLength: 8)
			Text(formatMicroseconds(run.durationMs * 1000))
				.font(.callout.monospacedDigit())
				.foregroundStyle(durationColor(run.durationMs * 1000))
				.frame(width: 64, alignment: .trailing)
		}
		.font(.callout)
	}

	private var narrow: some View {
		HStack(alignment: .firstTextBaseline, spacing: 8) {
			StatusDot(ok: run.ok, failedCalls: run.failedCalls).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
			VStack(alignment: .leading, spacing: 2) {
				HStack(alignment: .firstTextBaseline) {
					Text(run.headline).fontWeight(.medium).lineLimit(1)
					Spacer(minLength: 4)
					Text(run.date.formatted(date: .omitted, time: .shortened)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
				}
				Text([run.timelineDetail, formatMicroseconds(run.durationMs * 1000)].compactMap { $0 }.joined(separator: " · "))
					.font(.caption)
					.foregroundStyle(failed ? Color.red.opacity(0.85) : .secondary)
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
		Button(action: toggle) {
			HStack(spacing: compact ? 8 : 10) {
				if !compact {
					Text(first.date.formatted(date: .omitted, time: .shortened))
						.font(.callout.monospacedDigit())
						.foregroundStyle(.secondary)
						.frame(width: 64, alignment: .leading)
				}
				StatusDot(ok: failed == 0, failedCalls: 0)
				if !compact { RunIcon(run: first) }
				Text(first.headline).fontWeight(.medium).lineLimit(1).layoutPriority(1)
				HStack(spacing: 3) {
					Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).rotationEffect(.degrees(open ? 90 : 0))
					Text("\(runs.count) runs")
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
					.frame(width: compact ? nil : 64, alignment: .trailing)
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
				}
				calls
				Collapsible(run.kind == "call" ? "Call" : "Script", detail: run.kind == "call" ? nil : plural(run.lines, "line"), open: run.lines <= 40) {
					CodeBlock(text: run.kind == "call" ? PrettyJSON.call(run.code) : run.code, language: .javascript)
				}
				if let output = run.outputPreview, !output.isEmpty {
					Collapsible("Output", detail: plural(output.count, "character")) {
						CodeBlock(text: PrettyJSON.readable(output))
					}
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
		if run.failedCalls > 0 { return ("exclamationmark.triangle.fill", .orange) }
		return ("checkmark.circle.fill", .green)
	}

	private var header: some View {
		HStack(alignment: .top, spacing: 12) {
			Image(systemName: status.0).font(.title2).foregroundStyle(status.1)
			VStack(alignment: .leading, spacing: 6) {
				Text(run.headline).font(.title3.weight(.semibold)).lineLimit(3).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
				let client = Text(run.client).foregroundStyle(.purple)
				let duration = Text(formatMicroseconds(run.durationMs * 1000)).foregroundStyle(durationColor(run.durationMs * 1000))
				let failed = run.failedCalls > 0 ? Text(" · \(run.failedCalls) failed").foregroundStyle(.red) : Text("")
				Text("\(client) · \(run.date.formatted(date: .abbreviated, time: .standard)) · \(duration) · \(plural(run.calls.count, "call"))\(failed)")
					.font(.caption)
					.foregroundStyle(.secondary)
					.fixedSize(horizontal: false, vertical: true)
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
		if let traceId = run.traceId {
			if let trace = store.traces[traceId] {
				TraceView(trace: trace).id(traceId)
			} else if let error = store.traceErrors[traceId] {
				LoadFailure(title: "Couldn’t load the trace", detail: error) { await store.retryTrace(traceId) }
			} else {
				ProgressView().controlSize(.small)
			}
		} else if !run.calls.isEmpty {
			// Before tracing was on: the calls and how long each took, without when.
			VStack(alignment: .leading, spacing: 4) {
				Text("Calls").font(.headline)
				ForEach(Array(run.calls.prefix(300).enumerated()), id: \.offset) { _, call in
					HStack {
						Image(systemName: call.ok ? "checkmark.circle" : "xmark.circle.fill").foregroundStyle(call.ok ? Color.secondary : .red)
						Text(call.id).lineLimit(1)
						Spacer()
						Text(formatMicroseconds(call.ms * 1000)).monospacedDigit().foregroundStyle(durationColor(call.ms * 1000))
					}
					.font(.callout)
				}
			}
		}
	}
}
