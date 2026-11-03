import SwiftUI

/// Overview: the first page. The last 24 hours in four cards (a card opens Activity, filtered to
/// what it counts), then what needs the user: requests waiting, and servers that need a sign-in or a
/// secret (the first few; Servers lists them all).
struct OverviewView: View {
	@Environment(Store.self) private var store

	var body: some View {
		RowsPage {
			RowsSection(title: "Last 24 hours") {
				if let stats = store.activityStats {
					OverviewCards(stats: stats).padding(.vertical, 8)
				} else {
					ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 86)
				}
			}
			RowsSection(title: "Needs you") { attention }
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

	@ViewBuilder private var attention: some View {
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
			AttentionRow(symbol: "hand.raised.fill", tint: .orange, title: "\(plural(store.waitingCount, "request")) waiting", detail: "An agent or a server is waiting for your answer.", action: "Review") {
				ApprovalPanel.shared.show()
			}
			.pageRow()
		}
		ForEach(servers.prefix(Self.shownServers)) { server in
			Button {
				store.go(to: Place(page: .servers, server: server.name))
			} label: {
				HStack(spacing: 12) {
					ServerIcon(name: server.name, kind: server.kind, size: 28)
					Text(server.name).fontWeight(.medium).lineLimit(1)
					Spacer(minLength: 4)
					Text(server.statusText).font(.callout).foregroundStyle(server.color).lineLimit(1)
					Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
				}
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.help("Open \(server.name)")
			.pageRow()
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
			.pageRow()
		}
	}

	/// Servers listed here before the rest are left to the Servers page.
	private static let shownServers = 5

	/// "6 servers ready" when nothing needs the user.
	private var readySummary: String {
		let ready = store.servers.filter { $0.enabled && !$0.needsUser }.count
		return ready == 0 ? "No servers yet" : "\(plural(ready, "server")) ready"
	}
}

/// Something waiting for the user, with the one button that deals with it.
private struct AttentionRow: View {
	let symbol: String
	let tint: Color
	let title: String
	let detail: String
	let action: String
	let perform: () -> Void

	var body: some View {
		HStack(spacing: 12) {
			SidebarIcon(symbol: symbol, tint: tint)
			VStack(alignment: .leading, spacing: 1) {
				Text(title).fontWeight(.medium)
				Text(detail).font(.callout).foregroundStyle(.secondary).lineLimit(1)
			}
			Spacer(minLength: 4)
			Button(action, action: perform)
		}
	}
}

/// The last 24 hours in four cards: runs by the hour, failed calls, the slowest tool, and the agents
/// at work. Failed calls opens Activity with only failures; the slowest tool, with only its server.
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
					Sparkline(values: stats.hourly)
				}
			}
			.buttonStyle(.plain)
			.help("Open Activity")
			Button {
				show(ActivityFilter(failedOnly: true))
			} label: {
				Card(title: "Failed calls") {
					Text(stats.failedCalls.formatted()).font(.title2.weight(.semibold)).monospacedDigit()
						.foregroundStyle(stats.failedCalls > 0 ? .red : .primary)
					Text("of \(plural(stats.calls, "call"))").font(.caption).foregroundStyle(.secondary)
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
						Text(toolName(slowest.tool)).font(.headline).lineLimit(2).minimumScaleFactor(0.85)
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
					Text(stats.agents.prefix(3).map(\.client).joined(separator: ", ")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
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

	private func toolName(_ tool: String) -> String {
		guard let server = store.server(forTool: tool) else { return tool }
		return String(tool.dropFirst(server.toolPrefix.count))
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
