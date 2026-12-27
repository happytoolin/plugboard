import SwiftUI

/// Overview at a glance: what is running now; three numbers for the last 24 hours (tokens saved,
/// runs, failed calls); the servers used most; what needs the user, when something does; and up to
/// three things worth a look, each a line linking to its runs. The detail lives in Activity and Servers.
struct OverviewView: View {
	@Environment(Store.self) private var store

	var body: some View {
		RowsPage {
			RunningStrip()
			RowsSection(title: "Last 24 hours") {
				if let stats = store.activityStats {
					Glance(stats: stats).padding(.vertical, 10)
				} else {
					ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 86)
				}
			}
			if let stats = store.activityStats, !stats.usage.isEmpty {
				RowsSection(title: "Most used") { MostUsed(stats: stats).padding(.vertical, 8) }
			}
			// Only when something does: an empty "Needs you" is one more thing to read.
			if store.waitingCount > 0 || !store.needsUser.isEmpty {
				RowsSection(title: "Needs you") { NeedsYou() }
			}
			let looks = WorthALook.items(store: store)
			if !looks.isEmpty {
				RowsSection(title: "Worth a look") {
					ForEach(looks) { LookRow(item: $0).pageRow(8) }
				}
			}
		}
		.navigationTitle("Overview")
		// Fresh while the page is open: the totals move as agents work.
		.task {
			while !Task.isCancelled {
				await store.loadActivityStats()
				await store.loadInsights()
				try? await Task.sleep(for: .seconds(30))
			}
		}
	}
}

// MARK: - At a glance

/// Three numbers for the last 24 hours: tokens saved (with the bar each run shows), runs, and failed
/// calls. Each opens Activity on what it counts.
private struct Glance: View {
	@Environment(Store.self) private var store
	let stats: ActivityStats

	var body: some View {
		HStack(alignment: .top, spacing: 40) {
			if let savings = stats.savings, savings.sentBytes > 0 {
				let share = Int((savings.keptOut / savings.sentBytes * 100).rounded())
				Figure(value: tokens(savings.keptOut), label: "tokens saved", tint: .green) {
					SavingsBar(sent: savings.sentBytes, read: savings.readChars).frame(width: 180)
					Text("\(share)% of server replies trimmed").font(.caption).foregroundStyle(.secondary)
				}
				.help(savingsHelp(savings))
			}
			Button { show(ActivityFilter()) } label: {
				Figure(value: stats.runs.formatted(), label: runsLabel, tint: .primary) { EmptyView() }
			}
			.buttonStyle(.plain)
			.help("Open Activity")
			Button { show(ActivityFilter(failedOnly: true)) } label: {
				Figure(value: stats.failedCalls.formatted(), label: "failed calls of \(stats.calls.formatted())", tint: stats.failedCalls > 0 ? .orange : .primary) { EmptyView() }
			}
			.buttonStyle(.plain)
			.help("Open the runs with failures")
			Spacer(minLength: 0)
		}
	}

	/// "runs · Claude Code"
	private var runsLabel: String {
		let agents = stats.agents.map { AgentIcon.name($0.client, in: store) }
		guard !agents.isEmpty else { return "runs" }
		return "runs · \(agents.count <= 2 ? agents.joined(separator: ", ") : "\(plural(agents.count, "agent"))")"
	}

	private func savingsHelp(_ savings: ActivityStats.Savings) -> String {
		var lines = ["Servers sent \(bytes(savings.sentBytes)); agents read \(bytes(savings.readChars)) of what the scripts returned. Tokens are estimated at about four characters each."]
		if savings.runs > 0 { lines.append("About \(tokens(savings.keptOut / Double(savings.runs))) tokens saved per run.") }
		if let definitions = stats.definitions { lines.append("\(definitions.tools.formatted()) tool definitions (\(tokens(definitions.chars)) tokens) are never loaded into agents.") }
		if savings.caught > 0 { lines.append("\(plural(savings.caught, "bad call")) caught before sending.") }
		return lines.joined(separator: "\n")
	}

	private func show(_ filter: ActivityFilter) {
		store.activityFilter = filter
		store.navigate(to: .activity(nil))
	}
}

/// A big number with a short label under it, and anything else below.
private struct Figure<Extra: View>: View {
	let value: String
	let label: String
	let tint: Color
	@ViewBuilder let extra: () -> Extra

	var body: some View {
		VStack(alignment: .leading, spacing: 3) {
			Text(value).font(.system(size: 30, weight: .semibold)).monospacedDigit().foregroundStyle(tint)
			Text(label).font(.callout).foregroundStyle(.secondary)
			extra()
		}
		.contentShape(Rectangle())
	}
}

/// The servers called most in the last 24 hours, as chips with their call counts. A click shows
/// that server's runs.
private struct MostUsed: View {
	@Environment(Store.self) private var store
	let stats: ActivityStats

	var body: some View {
		let servers = byServer
		FlowLayout(spacing: 8, lineSpacing: 8) {
			ForEach(servers.prefix(6), id: \.name) { entry in
				Button {
					store.activityFilter = ActivityFilter(server: entry.name)
					store.navigate(to: .activity(nil))
				} label: {
					HStack(spacing: 6) {
						if let server = store.server(named: entry.name) { ServerIcon(name: server.name, kind: server.kind, size: 16) }
						Text(store.title(of: entry.name))
						Text(entry.calls.formatted()).monospacedDigit().foregroundStyle(.secondary)
						if entry.failed > 0 { Text("\(entry.failed) failed").foregroundStyle(.orange) }
					}
					.font(.callout)
					.padding(.horizontal, 10)
					.padding(.vertical, 5)
					.background(Color.primary.opacity(0.06), in: Capsule())
					.contentShape(Capsule())
					.fixedSize()
				}
				.buttonStyle(.plain)
				.help("\(store.title(of: entry.name)): \(plural(entry.calls, "call")) in the last 24 hours. Click to see its runs.")
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
	}

	/// Calls added up by server, most first. Plugboard's own tools are left out.
	private var byServer: [(name: String, calls: Int, failed: Int)] {
		var totals: [String: (calls: Int, failed: Int)] = [:]
		for use in stats.usage where !use.tool.hasPrefix("plugboard__") {
			let name = store.server(forTool: use.tool)?.name ?? use.tool.components(separatedBy: "__").first ?? use.tool
			totals[name, default: (0, 0)].calls += use.calls
			totals[name, default: (0, 0)].failed += use.failedCalls
		}
		return totals.map { (name: $0.key, calls: $0.value.calls, failed: $0.value.failed) }.sorted { $0.calls != $1.calls ? $0.calls > $1.calls : $0.name < $1.name }
	}
}

// MARK: - Worth a look

/// The insights in a sentence each, with the runs behind them a click away. At most three, the most
/// telling first: replies that say they failed, tools that keep failing, the same failing call sent
/// again and again, and tools whose replies are large.
struct WorthALook: Identifiable {
	let id: String
	let symbol: String
	let tint: Color
	let server: String?
	let title: String
	let detail: String?
	let filter: ActivityFilter

	@MainActor static func items(store: Store) -> [WorthALook] {
		var items: [WorthALook] = []
		func serverName(_ tool: String) -> String? { store.server(forTool: tool)?.name }
		func toolName(_ tool: String) -> String {
			guard let server = store.server(forTool: tool) else { return Readable.tool(tool) }
			return Readable.tool(String(tool.dropFirst(server.toolPrefix.count)))
		}
		// Replies that say something went wrong, though the call went through.
		let day = Date().addingTimeInterval(-86_400)
		var said: [String: (count: Int, text: String)] = [:]
		for run in store.activity where run.date > day && run.mentionsError {
			guard let tool = run.callGroups.first?.tool, let server = serverName(tool), let text = run.outputGist?.text else { continue }
			said[server] = ((said[server]?.count ?? 0) + 1, said[server]?.text ?? text)
		}
		for (server, found) in said.sorted(by: { $0.value.count > $1.value.count }) {
			items.append(WorthALook(id: "said-\(server)", symbol: "quote.bubble", tint: .orange, server: server, title: "\(store.title(of: server)) replies report errors · \(plural(found.count, "run"))", detail: shortened(found.text, to: 300), filter: ActivityFilter(server: server)))
		}
		guard let insights = store.insights else { return Array(items.prefix(3)) }
		for failing in insights.failing where failing.failed >= 3 && Double(failing.failed) / Double(max(failing.calls, 1)) >= 0.03 {
			let reason = failing.errors.first.map(\.message).flatMap(Self.readable)
			items.append(WorthALook(id: "failing-\(failing.tool)", symbol: "exclamationmark.triangle", tint: .red, server: serverName(failing.tool), title: "\(toolName(failing.tool)) · \(failing.failed) of \(failing.calls) failed", detail: reason, filter: ActivityFilter(server: serverName(failing.tool), failedOnly: true)))
		}
		for repeat_ in insights.repeats where repeat_.failures >= 3 {
			items.append(WorthALook(id: "repeat-\(repeat_.tool)-\(repeat_.args)", symbol: "arrow.clockwise", tint: .orange, server: serverName(repeat_.tool), title: "\(toolName(repeat_.tool)) · the same failing call sent \(repeat_.failures) times", detail: Self.readable(repeat_.message), filter: ActivityFilter(server: serverName(repeat_.tool), failedOnly: true)))
		}
		for large in insights.large where large.avgBytes >= 20_000 {
			let read = large.fieldsRead.isEmpty ? nil : "Scripts read \(plural(large.fieldsRead.count, "field")) of it"
			items.append(WorthALook(id: "large-\(large.tool)", symbol: "shippingbox", tint: .blue, server: serverName(large.tool), title: "\(toolName(large.tool)) · replies \(bytes(large.avgBytes)) on average", detail: read, filter: ActivityFilter(server: serverName(large.tool))))
		}
		return Array(items.prefix(3))
	}

	/// An error in words: without the tool id it starts with, and left out when it is mostly JSON.
	static func readable(_ message: String) -> String? {
		var text = message
		if let colon = text.range(of: ": "), !text[..<colon.lowerBound].contains(" ") { text = String(text[colon.upperBound...]) }
		guard !text.contains("{\""), !text.isEmpty else { return nil }
		return shortened(text, to: 300)
	}
}

private struct LookRow: View {
	@Environment(Store.self) private var store
	let item: WorthALook

	var body: some View {
		Button {
			store.activityFilter = item.filter
			store.navigate(to: .activity(nil))
		} label: {
			HStack(spacing: 10) {
				if let server = item.server, let known = store.server(named: server) {
					ServerIcon(name: known.name, kind: known.kind, size: 18)
				} else {
					Image(systemName: item.symbol).foregroundStyle(item.tint).frame(width: 18)
				}
				Text(item.title).lineLimit(1)
				Spacer(minLength: 8)
				Text("See").font(.callout).foregroundStyle(Color.accentColor)
				Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help(item.detail.map { "\($0)\n\nClick to see these runs." } ?? "Click to see these runs.")
	}
}

/// What the daemon found in the last 24 hours' runs (`/api/insights`): only the parts Overview shows.
struct Insights: Decodable, Sendable, Equatable {
	var failing: [Failing] = []
	var repeats: [Repeat] = []
	var large: [Large] = []

	struct Failing: Decodable, Sendable, Equatable {
		let tool: String
		let calls: Int
		let failed: Int
		var errors: [ErrorCount] = []
	}

	struct ErrorCount: Decodable, Sendable, Equatable {
		let message: String
		let count: Int
	}

	struct Repeat: Decodable, Sendable, Equatable {
		let tool: String
		let args: String
		let failures: Int
		let message: String
	}

	struct Large: Decodable, Sendable, Equatable {
		let tool: String
		let calls: Int
		let avgBytes: Double
		var fieldsRead: [Field] = []
	}

	struct Field: Decodable, Sendable, Equatable {
		let path: String
	}

	private enum Keys: String, CodingKey { case failing, repeats, large }

	/// Each list on its own: one that doesn't read leaves the others.
	init(from decoder: Decoder) throws {
		let c = try decoder.container(keyedBy: Keys.self)
		failing = (try? c.decode(Lossy<Failing>.self, forKey: .failing))?.items ?? []
		repeats = (try? c.decode(Lossy<Repeat>.self, forKey: .repeats))?.items ?? []
		large = (try? c.decode(Lossy<Large>.self, forKey: .large))?.items ?? []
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
					Text(server.displayName).lineLimit(1)
					Spacer(minLength: 4)
					Text(server.statusText).font(.callout).foregroundStyle(server.color).lineLimit(1)
					Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
				}
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.help("Open \(server.displayName)")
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
