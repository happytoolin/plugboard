import SwiftUI

/// Overview: the day in a few sentences. What is running now; what agents did in the last 24 hours
/// and what Plugboard kept out of their context; what needs the user; and up to three things worth a
/// look, each a link to the runs behind it. The detail lives in Activity and Servers.
struct OverviewView: View {
	@Environment(Store.self) private var store

	var body: some View {
		RowsPage {
			RunningStrip()
			RowsSection(title: "Last 24 hours") {
				if let stats = store.activityStats {
					Briefing(stats: stats).padding(.vertical, 8)
				} else {
					ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 86)
				}
			}
			RowsSection(title: "Needs you") { NeedsYou() }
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

// MARK: - The day in sentences

/// What happened, in words: who ran how much and where, what Plugboard kept out of their context
/// (with the bar Activity shows for each run), and what failed.
private struct Briefing: View {
	@Environment(Store.self) private var store
	let stats: ActivityStats

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			if stats.runs == 0 {
				Text("Nothing ran in the last 24 hours.").font(.title3)
			} else {
				Text(activity).font(.title3).fixedSize(horizontal: false, vertical: true)
			}
			if let savings = stats.savings, savings.sentBytes > 0 {
				let share = Int((savings.keptOut / savings.sentBytes * 100).rounded())
				(Text("Plugboard kept ") + Text("\(tokens(savings.keptOut)) tokens").foregroundStyle(.green).bold() + Text(" out of their context (\(share)% of what servers sent back)."))
					.font(.title3)
					.fixedSize(horizontal: false, vertical: true)
				SavingsBar(sent: savings.sentBytes, read: savings.readChars).frame(maxWidth: 460)
			}
			if stats.runs > 0 {
				failures.font(.title3).fixedSize(horizontal: false, vertical: true)
			}
			if !details.isEmpty {
				Text(details.joined(separator: " · ")).font(.callout).foregroundStyle(.secondary)
			}
		}
		.frame(maxWidth: 760, alignment: .leading)
	}

	/// "Claude Code made 314 runs across 6 servers."
	private var activity: AttributedString {
		let agents = stats.agents.map { AgentIcon.name($0.client, in: store) }
		let who = agents.isEmpty ? "Agents" : agents.count <= 2 ? agents.joined(separator: " and ") : "\(agents.prefix(2).joined(separator: ", ")) and \(plural(agents.count - 2, "more agent"))"
		var servers = Set<String>()
		for tool in stats.usedTools where !tool.hasPrefix("plugboard__") {
			servers.insert(store.server(forTool: tool)?.name ?? tool.components(separatedBy: "__").first ?? tool)
		}
		var text = AttributedString(who)
		text.font = .title3.bold()
		var runs = AttributedString(plural(stats.runs, "run"))
		runs.font = .title3.bold()
		text += AttributedString(" made ") + runs
		if !servers.isEmpty { text += AttributedString(" across \(plural(servers.count, "server"))") }
		return text + AttributedString(".")
	}

	/// "70 of 1,478 calls failed, most of them Analyze datadog logs (24). The rest worked."
	private var failures: Text {
		guard stats.failedCalls > 0 else { return Text("No calls failed.") }
		var sentence = Text("\(stats.failedCalls.formatted()) of \(plural(stats.calls, "call")) failed").foregroundStyle(.orange)
		if let worst = stats.tools.max(by: { $0.failedCalls < $1.failedCalls }), worst.failedCalls > 1, worst.failedCalls * 3 >= stats.failedCalls {
			sentence = sentence + Text(", most of them \(toolName(worst.tool)) (\(worst.failedCalls))")
		}
		return sentence + Text(". The rest worked.")
	}

	private var details: [String] {
		[
			stats.savings.flatMap { $0.runs > 0 && $0.keptOut > 0 ? "\(tokens($0.keptOut / Double($0.runs))) tokens per run" : nil },
			stats.definitions.map { "\($0.tools.formatted()) tool definitions (\(tokens($0.chars)) tokens) never loaded" },
			stats.savings.flatMap { $0.caught > 0 ? "\(plural($0.caught, "bad call")) caught before sending" : nil },
		].compactMap { $0 }
	}

	private func toolName(_ tool: String) -> String {
		guard let server = store.server(forTool: tool) else { return Readable.tool(tool) }
		return Readable.tool(String(tool.dropFirst(server.toolPrefix.count)))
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
			items.append(WorthALook(id: "said-\(server)", symbol: "quote.bubble", tint: .orange, server: server, title: "\(server)’s replies say something went wrong (\(plural(found.count, "run")))", detail: shortened(found.text, to: 140), filter: ActivityFilter(server: server)))
		}
		guard let insights = store.insights else { return Array(items.prefix(3)) }
		for failing in insights.failing where failing.failed >= 3 && Double(failing.failed) / Double(max(failing.calls, 1)) >= 0.03 {
			let reason = failing.errors.first.map(\.message).flatMap(Self.readable)
			items.append(WorthALook(id: "failing-\(failing.tool)", symbol: "exclamationmark.triangle", tint: .red, server: serverName(failing.tool), title: "\(toolName(failing.tool)) failed \(failing.failed) of \(plural(failing.calls, "time"))", detail: reason, filter: ActivityFilter(server: serverName(failing.tool), failedOnly: true)))
		}
		for repeat_ in insights.repeats where repeat_.failures >= 3 {
			items.append(WorthALook(id: "repeat-\(repeat_.tool)-\(repeat_.args)", symbol: "arrow.clockwise", tint: .orange, server: serverName(repeat_.tool), title: "The same failing \(toolName(repeat_.tool)) call was sent \(repeat_.failures) times", detail: Self.readable(repeat_.message), filter: ActivityFilter(server: serverName(repeat_.tool), failedOnly: true)))
		}
		for large in insights.large where large.avgBytes >= 20_000 {
			let read = large.fieldsRead.isEmpty ? nil : "Scripts read \(plural(large.fieldsRead.count, "field")) of it"
			items.append(WorthALook(id: "large-\(large.tool)", symbol: "shippingbox", tint: .blue, server: serverName(large.tool), title: "\(toolName(large.tool)) replies are \(bytes(large.avgBytes)) on average", detail: read, filter: ActivityFilter(server: serverName(large.tool))))
		}
		return Array(items.prefix(3))
	}

	/// An error in words: without the tool id it starts with, and left out when it is mostly JSON.
	static func readable(_ message: String) -> String? {
		var text = message
		if let colon = text.range(of: ": "), !text[..<colon.lowerBound].contains(" ") { text = String(text[colon.upperBound...]) }
		guard !text.contains("{\""), !text.isEmpty else { return nil }
		return shortened(text, to: 140)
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
			HStack(alignment: .firstTextBaseline, spacing: 10) {
				if let server = item.server, let known = store.server(named: server) {
					ServerIcon(name: known.name, kind: known.kind, size: 18).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 4 }
				} else {
					Image(systemName: item.symbol).foregroundStyle(item.tint).frame(width: 18)
				}
				VStack(alignment: .leading, spacing: 2) {
					Text(item.title).fontWeight(.medium)
					if let detail = item.detail { Text(detail).font(.callout).foregroundStyle(.secondary).lineLimit(2) }
				}
				Spacer(minLength: 8)
				Text("See runs").font(.callout).foregroundStyle(Color.accentColor)
				Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help("Open these runs in Activity")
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
