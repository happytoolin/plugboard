import SwiftUI

/// Overview at a glance: first what waits for the person, then what runs now, what is worth a look, and
/// last the numbers for the last 24 hours and the servers used most. Before the first run there is
/// nothing to look at yet, so it is the setup instead. The detail lives in Activity and Servers.
struct OverviewView: View {
	@Environment(Store.self) private var store

	var body: some View {
		let setup = Setup(servers: store.servers, agents: store.agents, runs: store.activity)
		let looks = WorthALook.items(store: store)
		RowsPage {
			// Until the runs were read once, "none" only means not known yet.
			let fresh = store.activityLoaded && !setup.done.contains(.run)
			// The first request or call is the setup working: from then on the page shows that, not the steps.
			let started = store.waitingCount > 0 || !store.running.isEmpty
			if fresh, !started { Welcome(setup: setup) }
			if store.waitingCount > 0 || !store.needsUser.isEmpty {
				RowsSection(title: "Needs you") { NeedsYou() }
			}
			if !fresh, store.activityLoaded, store.servers.isEmpty { RowsSection(title: "Needs you") { NoServers() } }
			RunningStrip()
			if !fresh {
				// Runs from the terminal, or servers all removed since: the steps that are left. The agents
				// are read once before this page shows; an empty list isn't "none connected".
				if !setup.complete, store.activityLoaded, !store.servers.isEmpty, !store.agents.isEmpty {
					RowsSection(title: "Set up") { SetupSteps(setup: setup).padding(.vertical, 6) }
				}
				if !looks.isEmpty {
					RowsSection(title: "Worth a look") {
						ForEach(looks) { LookRow(item: $0).pageRow() }
					}
				}
				RowsSection(title: "Last 24 hours") {
					if let stats = store.activityStats {
						if stats.runs > 0 { Glance(stats: stats).padding(.vertical, 10) } else { QuietDay() }
					} else {
						Glance(stats: .placeholder)
							.redacted(reason: .placeholder)
							.disabled(true)
							.padding(.vertical, 10)
							.accessibilityElement()
							.accessibilityLabel("Loading the last 24 hours")
					}
				}
				if store.activityStats?.runs == 0, let last = store.activity.first {
					RowsSection(title: "Last run") { LastRun(run: last).pageRow() }
				}
				// Not while there are no servers: their logos would say otherwise.
				if store.activityStats?.usage.isEmpty == false, !store.servers.isEmpty {
					RowsSection(title: "Most used", help: "Calls to each server in the last 24 hours") { MostUsed() }
				}
			}
		}
		.navigationTitle("Overview")
		// Fresh while the page is open: the totals move as agents work.
		.task {
			while !Task.isCancelled {
				// Together, so the page fills in once.
				async let stats: Void = store.loadActivityStats()
				async let insights: Void = store.loadInsights()
				_ = await (stats, insights)
				try? await Task.sleep(for: .seconds(30))
			}
		}
	}
}

/// Every server was removed after there had been runs: what that means, and the ways to have one again.
private struct NoServers: View {
	@Environment(Store.self) private var store

	var body: some View {
		HStack(spacing: 12) {
			Image(systemName: "server.rack").font(.title2).foregroundStyle(.secondary).frame(width: 32)
			VStack(alignment: .leading, spacing: 2) {
				Text("No servers").fontWeight(.medium)
				Text("Your agents have no tools until you add one.").font(.callout).foregroundStyle(.secondary)
			}
			Spacer(minLength: 12)
			Button("Add…") { store.sheet = .addServer }
			Button("Import…") { store.sheet = .importServers }.buttonStyle(.borderedProminent)
		}
		.pageRow()
	}
}

// MARK: - At a glance

/// Three numbers for the last 24 hours: runs, failed calls, and tokens saved (with the bar each run
/// shows). The first two open Activity on what they count.
private struct Glance: View {
	@Environment(Store.self) private var store
	@Environment(\.redactionReasons) private var redacted
	let stats: ActivityStats

	var body: some View {
		HStack(alignment: .top, spacing: 40) {
			Button { show(ActivityFilter()) } label: {
				Figure(value: stats.runs.formatted(), label: runsLabel, tint: .primary) { EmptyView() }
			}
			.buttonStyle(.plain)
			.help("Open Activity")
			Button { show(ActivityFilter(failedOnly: true)) } label: {
				Figure(value: stats.failedCalls.formatted(), label: redacted.isEmpty ? "of \(plural(stats.calls, "call")) failed" : "failed calls", tint: stats.failedCalls > 0 && redacted.isEmpty ? .orange : .primary) { EmptyView() }
			}
			.buttonStyle(.plain)
			.help("Open the runs with failures")
			if let savings = stats.savings, savings.sentBytes > 0 {
				let share = Int((savings.keptOut / savings.sentBytes * 100).rounded())
				Figure(value: tokens(savings.keptOut), label: "tokens saved", tint: .primary) {
					// While loading, a blank like the rest: colors would say something.
					if redacted.isEmpty {
						SavingsBar(sent: savings.sentBytes, read: savings.readChars).frame(width: 180)
					} else {
						Capsule().fill(.fill.tertiary).frame(width: 180, height: 7)
					}
					Text("Agents read \(max(1, 100 - share))% of what servers sent").font(.caption).foregroundStyle(.secondary)
				}
				.help(savingsHelp(savings))
			}
			Spacer(minLength: 0)
		}
	}

	/// "runs by Claude Code", "runs by 3 agents"
	private var runsLabel: String {
		if !redacted.isEmpty { return "runs" }
		let agents = stats.agents.map { AgentIcon.name($0.client, in: store) }
		let runs = stats.runs == 1 ? "run" : "runs"
		guard !agents.isEmpty else { return runs }
		return "\(runs) by \(agents.count <= 2 ? agents.joined(separator: " and ") : plural(agents.count, "agent"))"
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

private extension ActivityStats {
	/// Numbers of a usual size, drawn as blanks in the final layout while the real ones load.
	static var placeholder: ActivityStats {
		var stats = ActivityStats(since: 0, runs: 200, failedRuns: 0, calls: 800, failedCalls: 20, agents: [Agent(client: "claude-code", runs: 200)], slowest: nil, hourly: [])
		stats.savings = .init(runs: 0, sentBytes: 14_000_000, readChars: 700_000, keptOut: 13_300_000, caught: 0)
		return stats
	}
}

/// No runs in the last 24 hours: that nothing is wrong, instead of three zeros.
private struct QuietDay: View {
	@Environment(Store.self) private var store

	/// "7 servers and 3 agents are ready."
	private var ready: String? {
		let servers = store.servers.filter { $0.group == .ready }.count, agents = store.connectedAgents.count
		guard servers > 0 else { return nil }
		return agents > 0 ? "\(plural(servers, "server")) and \(plural(agents, "agent")) are ready." : "\(plural(servers, "server")) \(servers == 1 ? "is" : "are") ready."
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 2) {
			Text("Nothing ran").fontWeight(.medium)
			if let ready { Text(ready).font(.callout).foregroundStyle(.secondary) }
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.pageRow()
	}
}

/// The newest run, when it is older than the numbers: who ran what, and when. A click opens it.
private struct LastRun: View {
	@Environment(Store.self) private var store
	let run: Execution

	var body: some View {
		Button { store.openRun(run) } label: {
			HStack(spacing: 12) {
				AgentIcon(id: run.client, size: 32)
				VStack(alignment: .leading, spacing: 2) {
					Text(run.headline).fontWeight(.medium)
					Text("\(AgentIcon.name(run.client, in: store)), \(run.date.formatted(.relative(presentation: .named)))").font(.callout).foregroundStyle(.secondary)
				}
				.lineLimit(1)
				Spacer(minLength: 8)
				Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help("Open this run")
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
			// What is being counted stays readable while the count loads.
			Text(label).font(.callout).foregroundStyle(.secondary).unredacted()
			extra()
		}
		.contentShape(Rectangle())
	}
}

/// The servers called most in the last 24 hours, with their call counts, in columns so names and
/// numbers line up. A click shows that server's runs.
private struct MostUsed: View {
	@Environment(Store.self) private var store
	/// Three columns, or two when the window is narrow: six servers fill either.
	@State private var narrow = false

	var body: some View {
		let servers = store.usage.sorted { $0.value.calls != $1.value.calls ? $0.value.calls > $1.value.calls : $0.key < $1.key }
		LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 24), count: narrow ? 2 : 3), alignment: .leading, spacing: 0) {
			ForEach(servers.prefix(6), id: \.key) { name, use in
				Button {
					store.activityFilter = ActivityFilter(server: name)
					store.navigate(to: .activity(nil))
				} label: {
					HStack(spacing: 12) {
						ServerIcon(name: name, kind: store.server(named: name)?.kind ?? "http", size: 32)
						VStack(alignment: .leading, spacing: 2) {
							// One removed since has no name but its id.
							Text(store.server(named: name) == nil ? Readable.tool(name) : store.title(of: name))
							HStack(spacing: 6) {
								Text(plural(use.calls, "call")).foregroundStyle(.secondary)
								if use.failed > 0 { Text("\(use.failed.formatted()) failed").foregroundStyle(.orange) }
							}
							.font(.callout)
							.monospacedDigit()
						}
						.lineLimit(1)
						Spacer(minLength: 0)
					}
					.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				.help("Show \(store.title(of: name))’s runs")
				.padding(.vertical, 8)
			}
		}
		.onGeometryChange(for: Bool.self) { $0.size.width < 560 } action: { narrow = $0 }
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
			items.append(WorthALook(id: "said-\(server)", symbol: "quote.bubble", tint: .orange, server: server, title: "\(store.title(of: server)) replied with errors in \(plural(found.count, "run"))", detail: shortened(found.text, to: 300), filter: ActivityFilter(server: server)))
		}
		guard let insights = store.insights else { return Array(items.prefix(3)) }
		for failing in insights.failing where failing.failed >= 3 && Double(failing.failed) / Double(max(failing.calls, 1)) >= 0.03 {
			let reason = failing.errors.first.map(\.message).flatMap(Self.readable)
			items.append(WorthALook(id: "failing-\(failing.tool)", symbol: "exclamationmark.triangle", tint: .red, server: serverName(failing.tool), title: "\(toolName(failing.tool)) failed \(failing.failed.formatted()) of \(plural(failing.calls, "time"))", detail: reason, filter: ActivityFilter(server: serverName(failing.tool), failedOnly: true)))
		}
		for repeat_ in insights.repeats where repeat_.failures >= 3 {
			items.append(WorthALook(id: "repeat-\(repeat_.tool)-\(repeat_.args)", symbol: "arrow.clockwise", tint: .orange, server: serverName(repeat_.tool), title: "\(toolName(repeat_.tool)): the same failing call, \(plural(repeat_.failures, "time"))", detail: Self.readable(repeat_.message), filter: ActivityFilter(server: serverName(repeat_.tool), failedOnly: true)))
		}
		for large in insights.large where large.avgBytes >= 20_000 {
			let read = large.fieldsRead.isEmpty ? "Large replies take longer. Asking for less of them helps." : "Agents use only \(plural(large.fieldsRead.count, "field")) of them: \(large.fieldsRead.prefix(3).map(\.path).joined(separator: ", "))\(large.fieldsRead.count > 3 ? ", …" : "")"
			items.append(WorthALook(id: "large-\(large.tool)", symbol: "shippingbox", tint: .blue, server: serverName(large.tool), title: "\(toolName(large.tool)) replies are large: \(bytes(large.avgBytes)) on average", detail: read, filter: ActivityFilter(server: serverName(large.tool))))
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

	/// Where a click goes: "Failed Runs", "GitHub Runs".
	private var destination: String {
		if item.filter.failedOnly { return "Failed Runs" }
		return item.server.map { "\(store.title(of: $0)) Runs" } ?? "Runs"
	}

	var body: some View {
		Button {
			store.activityFilter = item.filter
			store.navigate(to: .activity(nil))
		} label: {
			HStack(spacing: 12) {
				if let server = item.server, let known = store.server(named: server) {
					ServerIcon(name: known.name, kind: known.kind, size: 32)
				} else {
					Image(systemName: item.symbol).foregroundStyle(item.tint).frame(width: 32)
				}
				VStack(alignment: .leading, spacing: 2) {
					Text(item.title).fontWeight(.medium)
					if let detail = item.detail { Text(detail).font(.callout).foregroundStyle(.secondary) }
				}
				.lineLimit(1)
				Spacer(minLength: 8)
				Text(destination).font(.callout).foregroundStyle(.secondary)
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

/// What waits for the person: the request the panel shows, in words, then the servers that need a
/// sign-in, a secret, or another address, each with its button. The first few; the rest on Servers.
private struct NeedsYou: View {
	@Environment(Store.self) private var store
	/// Servers listed here before the rest are left to the Servers page.
	private static let shownServers = 4

	var body: some View {
		let servers = store.needsUser
		if let request = WaitingRequest(store: store) { RequestRow(request: request).pageRow() }
		ForEach(servers.prefix(Self.shownServers)) { ServerRow(server: $0).pageRow() }
		if servers.count > Self.shownServers {
			Button {
				store.go(to: Place(page: .servers))
			} label: {
				HStack {
					let more = servers.count - Self.shownServers
					Text("\(plural(more, "more server")) \(more == 1 ? "needs" : "need") you").foregroundStyle(.secondary)
					Spacer()
					Text("Servers").font(.callout).foregroundStyle(.secondary)
					Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
				}
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.pageRow(8)
		}
	}
}

/// The request the approval panel shows first (the oldest), said as the panel says it: who wants to run
/// what, where, how long there is to answer, and how many more wait behind it.
struct WaitingRequest: Equatable {
	let title: String
	let place: String
	/// The server it is about; nil for a change to Plugboard itself.
	let server: String?
	/// What happens when nobody answers: a call is denied, a question closes.
	let otherwise: String
	let expires: Date
	let more: Int

	@MainActor init?(store: Store) {
		more = store.waitingCount - 1
		if let question = store.questions.first, store.approvals.first.map({ question.createdAt < $0.createdAt }) ?? true {
			let name = store.title(of: question.server)
			title = question.mode == .url ? "\(name) asks you to open a page" : "\(name) asks for some details"
			place = [question.client.map { "While \(AgentIcon.name($0, in: store)) works" }, question.mode == .url ? question.host : nil].compactMap { $0 }.joined(separator: ", on ")
			server = question.server
			otherwise = "Closes"
			expires = question.expires
		} else if let approval = store.approvals.first {
			title = "\(AgentIcon.name(approval.client, in: store)) wants to run \(approval.title ?? Readable.tool(approval.tool))"
			let own = approval.server == "plugboard"
			place = own ? "In Plugboard’s settings" : "On \(store.title(of: approval.server))\(approval.destructive ? ", changes data" : "")"
			server = own ? nil : approval.server
			otherwise = "Denies itself"
			expires = approval.expires
		} else {
			return nil
		}
	}

	/// "Denies itself in 1:44"
	func time(at now: Date) -> String {
		let left = expires.timeIntervalSince(now)
		// A broken expiry time must not crash the conversion.
		let seconds = left.isFinite ? Int(min(max(0, left), 86_400).rounded()) : 0
		return "\(otherwise) in \(seconds / 60):\(String(format: "%02d", seconds % 60))"
	}
}

private struct RequestRow: View {
	@Environment(Store.self) private var store
	let request: WaitingRequest

	var body: some View {
		HStack(spacing: 12) {
			if let name = request.server {
				ServerIcon(name: name, kind: store.server(named: name)?.kind ?? "http", size: 32)
			} else {
				Image(systemName: "hand.raised.fill").foregroundStyle(.orange).frame(width: 32)
			}
			VStack(alignment: .leading, spacing: 2) {
				Text(request.title).fontWeight(.medium)
				TimelineView(.periodic(from: .now, by: 1)) { context in
					HStack(spacing: 5) {
						if !request.place.isEmpty { Text("\(request.place) ·").foregroundStyle(.secondary) }
						Text(request.time(at: context.date)).monospacedDigit().foregroundStyle(.orange).fontWeight(.medium)
						if request.more > 0 { Text("· \(request.more.formatted()) more waiting").foregroundStyle(.secondary) }
					}
					.font(.callout)
				}
			}
			.lineLimit(1)
			Spacer(minLength: 8)
			Button("Review…") { ApprovalPanel.shared.show() }
				.buttonStyle(.borderedProminent)
				.help("See what it would run, then allow or deny it")
		}
	}
}
