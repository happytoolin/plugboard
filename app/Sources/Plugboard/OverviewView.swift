import Charts
import SwiftUI

/// Overview: the first page. What is running now; what Plugboard kept out of the agents' context;
/// the last 24 hours in four cards, each against the 24 hours before (a
/// card opens Activity, filtered to what it counts); runs by the hour, failures in red; what needs
/// the user; and the most used tools beside the latest failures.
struct OverviewView: View {
	@Environment(Store.self) private var store

	var body: some View {
		RowsPage {
			RunningStrip()
			RowsSection(title: "Last 24 hours") {
				if let stats = store.activityStats {
					SavingsSummary(stats: stats).padding(.top, 8)
					OverviewCards(stats: stats).padding(.vertical, 8)
				} else {
					ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 86)
				}
			}
			if let stats = store.activityStats, stats.runs > 0 {
				RowsSection(title: "Runs by hour") {
					HourlyChart(stats: stats).padding(.vertical, 8)
				}
			}
			RowsSection(title: "Needs you") { NeedsYou() }
			if let stats = store.activityStats, !stats.tools.isEmpty || !failures.isEmpty {
				HStack(alignment: .top, spacing: 24) {
					Panel(title: "Most used tools") {
						if stats.tools.isEmpty {
							Text("No calls yet.").foregroundStyle(.secondary).pageRow()
						} else {
							ForEach(stats.tools.prefix(6)) { ToolRow(use: $0, most: stats.tools.first?.calls ?? 1).pageRow(8) }
						}
					}
					Panel(title: "Latest failures") {
						if failures.isEmpty {
							Label("Nothing failed lately.", systemImage: "checkmark.circle").foregroundStyle(.secondary).pageRow()
						} else {
							ForEach(failures) { FailureRow(run: $0).pageRow(8) }
						}
					}
				}
			}
		}
		.navigationTitle("Overview")
		// Fresh while the page is open: the totals move as agents work.
		.task {
			while !Task.isCancelled {
				await store.loadActivityStats()
				try? await Task.sleep(for: .seconds(30))
			}
		}
	}

	/// The newest runs that failed or had a failed call.
	private var failures: [Execution] {
		Array(store.activity.filter { !$0.ok || $0.failedCalls > 0 }.prefix(5))
	}
}

/// A titled column of rows, for two side by side.
private struct Panel<Content: View>: View {
	let title: String
	@ViewBuilder let content: () -> Content

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			Text(title)
				.font(.subheadline.weight(.semibold))
				.foregroundStyle(.secondary)
				.padding(.top, 18)
				.padding(.bottom, 4)
			content()
		}
		.frame(maxWidth: .infinity, alignment: .topLeading)
	}
}

// MARK: - Cards

/// The last 24 hours in four cards: runs, failed calls, the slowest tool, and the agents at work.
/// Runs and failed calls say how they compare with the 24 hours before.
private struct OverviewCards: View {
	@Environment(Store.self) private var store
	let stats: ActivityStats

	var body: some View {
		HStack(alignment: .top, spacing: 10) {
			Button {
				show(ActivityFilter())
			} label: {
				Card(title: "Runs") {
					Text(stats.runs.formatted()).font(.title2.weight(.semibold)).monospacedDigit()
					Change(now: stats.runs, before: stats.previous?.runs, worseWhenUp: false)
				}
			}
			.buttonStyle(.plain)
			.help("Open Activity")
			Button {
				show(ActivityFilter(failedOnly: true))
			} label: {
				Card(title: "Failed calls") {
					HStack(alignment: .firstTextBaseline, spacing: 6) {
						Text(stats.failedCalls.formatted()).font(.title2.weight(.semibold)).monospacedDigit()
							.foregroundStyle(stats.failedCalls > 0 ? .red : .primary)
						Text("of \(plural(stats.calls, "call"))").font(.caption).foregroundStyle(.secondary).lineLimit(1)
					}
					Change(now: stats.failedCalls, before: stats.previous?.failedCalls, worseWhenUp: true)
				}
			}
			.buttonStyle(.plain)
			.help("Show the runs with failures")
			Button {
				if let slowest = stats.slowest, let server = store.server(forTool: slowest.tool)?.name {
					show(ActivityFilter(server: server))
				}
			} label: {
				Card(title: "Slowest tool") {
					if let slowest = stats.slowest {
						Text(toolName(slowest.tool, store: store)).font(.headline).lineLimit(1).minimumScaleFactor(0.85)
						Text("\(formatMicroseconds(slowest.avgMs * 1000)) avg · \(plural(slowest.calls, "call"))").font(.caption).foregroundStyle(.secondary).lineLimit(1)
					} else {
						Text("–").font(.title2.weight(.semibold)).foregroundStyle(.secondary)
					}
				}
			}
			.buttonStyle(.plain)
			.disabled(stats.slowest == nil)
			.help(stats.slowest.map { "\($0.tool): show the runs on its server" } ?? "")
			Button {
				store.navigate(to: .agents)
			} label: {
				Card(title: "Agents") {
					Text(stats.agents.count.formatted()).font(.title2.weight(.semibold)).monospacedDigit()
					Text(stats.agents.prefix(3).map { AgentIcon.name($0.client, in: store) }.joined(separator: ", ")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
				}
			}
			.buttonStyle(.plain)
			.help("Open Agents")
		}
	}

	/// Activity, showing what the card counts.
	private func show(_ filter: ActivityFilter) {
		store.activityFilter = filter
		store.navigate(to: .activity(nil))
	}
}

/// "▲ 12% from the day before", in red when the change is for the worse, else quiet.
private struct Change: View {
	let now: Int
	let before: Int?
	/// Failures: more is worse. Runs: more is only more.
	let worseWhenUp: Bool

	var body: some View {
		if let text {
			Text(text)
				.font(.caption)
				.foregroundStyle(worse ? Color.red : Color.secondary)
				.lineLimit(1)
		} else {
			// Holds the line, so the cards stay the same height.
			Text(" ").font(.caption)
		}
	}

	private var worse: Bool { worseWhenUp && before.map { now > $0 } == true }

	private var text: String? {
		guard let before else { return nil }
		if now == before { return now == 0 ? "None the day before either" : "Same as the day before" }
		if before == 0 { return "▲ \(now.formatted()) from none the day before" }
		let percent = Int((Double(now - before) / Double(before) * 100).rounded())
		if percent == 0 { return "About the same as the day before" }
		return "\(percent > 0 ? "▲" : "▼") \(abs(percent).formatted())% from the day before"
	}
}

private struct Card<Content: View>: View {
	let title: String
	@ViewBuilder let content: () -> Content
	@State private var hovering = false

	var body: some View {
		VStack(alignment: .leading, spacing: 4) {
			Text(title).font(.caption.weight(.medium)).foregroundStyle(.secondary)
			content()
		}
		.padding(12)
		.frame(maxWidth: .infinity, minHeight: 86, alignment: .topLeading)
		.background(Color.primary.opacity(hovering ? 0.07 : 0.04), in: RoundedRectangle(cornerRadius: 10))
		.overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.primary.opacity(0.08)))
		.contentShape(RoundedRectangle(cornerRadius: 10))
		.onHover { hovering = $0 }
		.animation(Motion.quick, value: hovering)
	}
}

// MARK: - Runs by hour

/// Runs in each of the last 24 hours as stacked bars: the ones that worked in a quiet gray, the ones
/// with a failure in red on top. Hovering an hour says its numbers.
private struct HourlyChart: View {
	let stats: ActivityStats
	@State private var hovered: Date?

	fileprivate struct Hour: Identifiable {
		let start: Date
		let worked: Int
		let failed: Int
		var id: Date { start }
	}

	private var hours: [Hour] {
		let since = Date(timeIntervalSince1970: stats.since / 1000)
		return stats.hourly.enumerated().map { index, total in
			let failed = min(total, index < stats.failedHourly.count ? stats.failedHourly[index] : 0)
			return Hour(start: since.addingTimeInterval(Double(index) * 3600), worked: total - failed, failed: failed)
		}
	}

	var body: some View {
		let hours = hours
		let shown = hovered.flatMap { date in hours.first { $0.start == date } }
		Chart {
			ForEach(hours) { hour in
				BarMark(x: .value("Hour", hour.start, unit: .hour), y: .value("Runs", hour.worked), width: .ratio(0.7))
					.foregroundStyle(by: .value("Runs", "Worked"))
					.clipShape(UnevenRoundedRectangle(topLeadingRadius: hour.failed == 0 ? 3 : 0, topTrailingRadius: hour.failed == 0 ? 3 : 0))
				BarMark(x: .value("Hour", hour.start, unit: .hour), y: .value("Runs", hour.failed), width: .ratio(0.7))
					.foregroundStyle(by: .value("Runs", "Failed"))
					.clipShape(UnevenRoundedRectangle(topLeadingRadius: 3, topTrailingRadius: 3))
			}
			if let shown {
				RuleMark(x: .value("Hour", shown.start, unit: .hour))
					.foregroundStyle(Color.primary.opacity(0.12))
					.lineStyle(StrokeStyle(lineWidth: 18))
					.zIndex(-1)
					.annotation(position: .top, spacing: 4, overflowResolution: .init(x: .fit(to: .chart), y: .disabled)) {
						HourTooltip(hour: shown)
					}
			}
		}
		.chartForegroundStyleScale(["Worked": Color.secondary.opacity(0.45), "Failed": Color.red])
		.chartLegend(position: .top, alignment: .trailing, spacing: 8)
		.chartXAxis {
			AxisMarks(values: .stride(by: .hour, count: 3)) { _ in
				AxisValueLabel(format: .dateTime.hour(), centered: true)
			}
		}
		.chartYAxis {
			AxisMarks(position: .leading, values: .automatic(desiredCount: 3)) { _ in
				AxisGridLine().foregroundStyle(Color.primary.opacity(0.08))
				AxisValueLabel()
			}
		}
		.chartOverlay { proxy in
			Rectangle().fill(.clear).contentShape(Rectangle())
				.onContinuousHover { phase in
					switch phase {
					case let .active(point):
						let date: Date? = proxy.value(atX: point.x)
						hovered = date.flatMap { date in hours.last { $0.start <= date }?.start }
					case .ended:
						hovered = nil
					}
				}
		}
		.frame(height: 150)
		.accessibilityLabel("Runs in each of the last 24 hours, and how many had a failure")
	}
}

/// One hour's numbers, over its bar.
private struct HourTooltip: View {
	let hour: HourlyChart.Hour

	var body: some View {
		VStack(alignment: .leading, spacing: 2) {
			Text(hour.start.formatted(.dateTime.hour().minute())).font(.caption.weight(.semibold))
			Text(plural(hour.worked + hour.failed, "run")).font(.caption)
			if hour.failed > 0 { Text("\(hour.failed.formatted()) with a failure").font(.caption).foregroundStyle(.secondary) }
		}
		.padding(.horizontal, 8)
		.padding(.vertical, 5)
		.background(.regularMaterial, in: RoundedRectangle(cornerRadius: 6))
		.overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.primary.opacity(0.1)))
	}
}

// MARK: - Needs you

/// Requests waiting and servers that need a sign-in or a secret: the first few, the rest on Servers.
private struct NeedsYou: View {
	@Environment(Store.self) private var store
	/// Servers listed here before the rest are left to the Servers page.
	private static let shownServers = 5

	var body: some View {
		let servers = store.needsUser
		if store.waitingCount == 0 && servers.isEmpty {
			HStack(spacing: 10) {
				Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
				Text("Nothing needs you.").foregroundStyle(.secondary)
				Spacer()
				Text(readySummary).font(.callout).foregroundStyle(.secondary)
			}
			.pageRow()
		}
		if store.waitingCount > 0 {
			HStack(spacing: 12) {
				SidebarIcon(symbol: "hand.raised.fill", tint: .orange)
				VStack(alignment: .leading, spacing: 1) {
					Text("\(plural(store.waitingCount, "request")) waiting").fontWeight(.medium)
					Text("An agent or a server is waiting for your answer.").font(.callout).foregroundStyle(.secondary).lineLimit(1)
				}
				Spacer(minLength: 4)
				Button("Review") { ApprovalPanel.shared.show() }
			}
			.pageRow()
		}
		ForEach(servers.prefix(Self.shownServers)) { server in
			Button {
				store.go(to: Place(page: .servers, server: server.name))
			} label: {
				HStack(spacing: 12) {
					ServerIcon(name: server.name, kind: server.kind, size: 22)
					Text(server.name).lineLimit(1)
					Spacer(minLength: 4)
					Text(server.statusText).font(.callout).foregroundStyle(server.color).lineLimit(1)
					Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
				}
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.help("Open \(server.name)")
			.pageRow(7)
		}
		if servers.count > Self.shownServers {
			Button {
				store.go(to: Place(page: .servers))
			} label: {
				HStack {
					let more = servers.count - Self.shownServers
					Text("\(plural(more, "more server")) \(more == 1 ? "needs" : "need") you").foregroundStyle(.secondary)
					Spacer()
					Text("Servers").foregroundStyle(Color.accentColor)
					Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
				}
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.pageRow(7)
		}
	}

	/// "6 servers ready" when nothing needs the user.
	private var readySummary: String {
		let ready = store.servers.filter { $0.enabled && !$0.needsUser }.count
		return ready == 0 ? "No servers yet" : "\(plural(ready, "server")) ready"
	}
}

// MARK: - Tools and failures

/// One of the most used tools: its server's icon, its name, a bar for its share of calls, and the
/// numbers. A click shows the runs on its server.
private struct ToolRow: View {
	@Environment(Store.self) private var store
	let use: ActivityStats.ToolUse
	let most: Int

	var body: some View {
		let server = store.server(forTool: use.tool)
		Button {
			if let name = server?.name {
				store.activityFilter = ActivityFilter(server: name)
				store.navigate(to: .activity(nil))
			}
		} label: {
			HStack(spacing: 10) {
				ServerIcon(name: server?.name ?? use.tool, kind: server?.kind ?? "http", size: 22)
				VStack(alignment: .leading, spacing: 4) {
					HStack(spacing: 6) {
						Text(toolName(use.tool, store: store)).lineLimit(1)
						Spacer(minLength: 4)
						if use.failedCalls > 0 {
							Text("\(use.failedCalls.formatted()) failed").font(.caption).foregroundStyle(.red)
						}
						Text("\(use.calls.formatted()) · \(formatMicroseconds(use.avgMs * 1000))").font(.caption).foregroundStyle(.secondary).monospacedDigit()
					}
					GeometryReader { geometry in
						Capsule().fill(Color.secondary.opacity(0.45))
							.frame(width: max(3, geometry.size.width * CGFloat(use.calls) / CGFloat(max(1, most))))
					}
					.frame(height: 3)
				}
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help("\(use.tool): \(plural(use.calls, "call")), \(formatMicroseconds(use.avgMs * 1000)) on average. Click to show the runs on its server.")
	}
}

/// A run that failed: when, which agent, and why. A click opens it in Activity.
private struct FailureRow: View {
	@Environment(Store.self) private var store
	let run: Execution

	var body: some View {
		Button {
			store.navigate(to: .activity(run.id))
		} label: {
			HStack(alignment: .top, spacing: 10) {
				Image(systemName: "xmark.octagon.fill").foregroundStyle(.red).font(.callout)
				VStack(alignment: .leading, spacing: 2) {
					HStack(spacing: 6) {
						Text(run.headline).lineLimit(1)
						Spacer(minLength: 4)
						Text(run.date, format: .relative(presentation: .named)).font(.caption).foregroundStyle(.secondary)
					}
					Text("\(AgentIcon.name(run.client, in: store))\(run.detailLine(in: store).map { " · \($0)" } ?? "")")
						.font(.caption).foregroundStyle(.secondary).lineLimit(1)
				}
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help("Open this run in Activity")
	}
}

/// A tool's name without its server's prefix, when the server is known.
/// A tool by its name in words, without its server's prefix.
@MainActor private func toolName(_ tool: String, store: Store) -> String {
	guard let server = store.server(forTool: tool) else { return Readable.tool(tool) }
	return Readable.tool(String(tool.dropFirst(server.toolPrefix.count)))
}
