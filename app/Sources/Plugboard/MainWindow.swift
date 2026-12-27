import SwiftUI

struct MainWindow: View {
	@Environment(Store.self) private var store
	/// The sidebar's search, as in System Settings: it narrows the pages by name and by what's on them.
	@State private var search = ""
	/// Snapshots can't draw the sidebar's glass: PLUGBOARD_SNAPSHOT_SIDEBAR=hidden leaves it out (the README's screenshots).
	@State private var columns: NavigationSplitViewVisibility = ProcessInfo.processInfo.environment["PLUGBOARD_SNAPSHOT_SIDEBAR"] == "hidden" ? .detailOnly : .automatic

	var body: some View {
		@Bindable var store = store
		NavigationSplitView(columnVisibility: $columns) {
			Sidebar(search: search) { search = "" }
				.searchable(text: $search, placement: .sidebar, prompt: "Search")
				.navigationSplitViewColumnWidth(min: 200, ideal: 220, max: 280)

		} detail: {
			Group {
				switch (store.section ?? .overview, store.daemon) {
				// Settings show whether it runs or not: Restart and the logs are here, and each part says what it waits for.
				case (.general, _): SettingsPage(page: .general) { GeneralSettings() }
				case (.approvals, _): SettingsPage(page: .approvals) { ApprovalSettings() }
				case (.access, _): SettingsPage(page: .access) { AgentAccessSettings() }
				case (_, .checking): ServiceChecking()
				case (_, .offline): ServiceStopped()
				case (.overview, _): OverviewView()
				case (.servers, _): ServersView()
				case (.activity, _): ActivityView()
				case (.agents, _): AgentsView()
				case (.discover, _): DiscoverView()
				}
			}
			// What failed shows at the bottom of the content and goes away by itself; it never blocks the window.
			.overlay(alignment: .bottom) {
				if let problem = store.problem {
					ProblemBanner(problem: problem) { store.dismissProblem() }
						.padding(.horizontal, 24)
						.padding(.bottom, 20)
						.transition(Motion.reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
						.id(problem.id)
				}
			}
		}
		.toolbar {
			// Back and Forward through the pages and server pages visited, as in System Settings.
			ToolbarItem(placement: .navigation) {
				ControlGroup {
					Button { store.goBack() } label: { Label("Back", systemImage: "chevron.backward") }
						.help("Back (⌘[)")
						.disabled(!store.canGoBack)
					Button { store.goForward() } label: { Label("Forward", systemImage: "chevron.forward") }
						.help("Forward (⌘])")
						.disabled(!store.canGoForward)
				}
				.controlGroupStyle(.navigation)
			}
			if store.waitingCount > 0 {
				ToolbarItem(placement: .primaryAction) {
					Button { ApprovalPanel.shared.show() } label: {
						Label("\(plural(store.waitingCount, "request")) waiting", systemImage: "hand.raised.fill")
					}
					.help("Calls and questions waiting for your answer")
				}
			}
			ToolbarItem(placement: .primaryAction) {
				Button {
					Task { await store.refresh() }
				} label: {
					// Turns while the refresh runs: the button says it heard you.
					Label("Refresh", systemImage: "arrow.clockwise")
						.symbolEffect(.rotate, options: .repeat(.continuous), isActive: store.refreshing && !Motion.reduceMotion)
				}
				.help("Reconnect and reload every server’s tools")
				.disabled(store.daemon == .offline || store.refreshing)
			}
		}
		.sheet(item: $store.sheet) { sheet in
			switch sheet {
			case .addServer: AddServerSheet()
			case .importServers: ImportSheet()
			}
		}
	}
}

/// The sidebar as System Settings lays it out: Plugboard itself at the top, its pages, then its
/// settings, each with its icon on a colored tile.
struct Sidebar: View {
	@Environment(Store.self) private var store
	let search: String
	/// Empties the search field.
	var clear: () -> Void = {}

	var body: some View {
		// The footer below the list, not over it: a long list of results ends above it.
		VStack(spacing: 0) {
			list
			footer
		}
		// Searching looks through every tool and the last 500 runs: load them when it starts.
		.task(id: search.isEmpty) {
			if !search.isEmpty { await store.loadSearch() }
		}
		// Return opens the best match, as it does in Spotlight.
		.onSubmit(of: .search) {
			if let first = found.first { open(first) }
		}
	}

	private var list: some View {
		List(selection: Binding(get: { store.section }, set: { if let page = $0 { store.go(to: Place(page: page)) } })) {
			if search.trimmingCharacters(in: .whitespaces).isEmpty {
				Section {
					ForEach(Page.allCases.filter { !$0.isSetting }) { row($0) }
				}
				Section("Settings") {
					ForEach(Page.allCases.filter(\.isSetting)) { row($0) }
				}
			} else {
				results
			}
		}
		.overlay {
			if !search.trimmingCharacters(in: .whitespaces).isEmpty && found.isEmpty { nothingFound }
		}
		.listStyle(.sidebar)
	}

	/// One page: its icon on a colored tile, its name, and what waits there, in words: a bare number
	/// would mean servers on one row and runs on the next.
	private func row(_ page: Page) -> some View {
		let badge = badge(for: page)
		return Label {
			Text(page.rawValue)
		} icon: {
			SidebarIcon(symbol: page.symbol, tint: page.tint)
		}
		.badge(badge?.text)
		.help(badge?.help ?? page.rawValue)
		.tag(page)
	}

	private func badge(for page: Page) -> (text: Text, help: String)? {
		switch page {
		case .servers:
			let waiting = store.needsUser
			guard !waiting.isEmpty else { return nil }
			let text = Text(waiting.count == 1 ? "1 needs you" : "\(waiting.count) need you")
			// The one badge that asks for something is the one in color, except on the selected row.
			return (store.section == page ? text : text.foregroundStyle(.orange), waiting.prefix(5).map { "\($0.displayName): \($0.statusText.lowercased())" }.joined(separator: "\n"))
		case .activity:
			let recent = store.activity.prefix(10)
			let failed = recent.filter { !$0.ok || $0.failedCalls > 0 }.count
			guard failed > 0 else { return nil }
			return (Text("\(failed) failed"), "\(failed) of the last \(plural(recent.count, "run")) failed, or had a call that did")
		case .overview, .agents, .discover, .general, .approvals, .access: return nil
		}
	}

	/// What the search found: fuzzy for pages, settings, servers, and tools; plain words for runs.
	private var found: SearchResults {
		SearchResults.find(search, servers: store.servers, tools: store.catalog, runs: store.searchRuns.isEmpty ? store.activity : store.searchRuns)
	}

	@ViewBuilder private var results: some View {
		let found = found
		if !found.pages.isEmpty {
			Section("Pages") { ForEach(found.pages) { row($0) } }
		}
		if !found.settings.isEmpty {
			Section("Settings") {
				ForEach(found.settings) { setting in
					result(.setting(setting), title: setting.title, detail: Text(setting.page.rawValue), help: "Open \(setting.page.rawValue) settings") {
						SidebarIcon(symbol: setting.page.symbol, tint: setting.page.tint)
					}
				}
			}
		}
		if !found.servers.isEmpty {
			Section("Servers") {
				ForEach(found.servers) { server in
					result(.server(server), title: server.displayName, detail: marked(server.note.flatMap { $0.isEmpty ? nil : $0 } ?? server.statusText), help: "Open \(server.displayName)’s page") {
						ServerIcon(name: server.name, kind: server.kind, size: 21)
					}
				}
			}
		}
		if !found.tools.isEmpty {
			Section(heading("Tools", shown: found.tools.count, of: found.toolCount)) {
				ForEach(found.tools) { tool in
					let server = store.title(of: tool.server)
					result(.tool(tool), title: tool.title ?? Readable.tool(tool.name), detail: tool.summary.isEmpty ? Text(server) : Text("\(server) · \(marked(tool.summary))"), help: "Open \(server)’s page at this tool\n\(tool.id)") {
						ServerIcon(name: tool.server, kind: store.server(named: tool.server)?.kind ?? "http", size: 21)
					}
				}
			}
		}
		if !found.runs.isEmpty {
			Section(heading("Runs", shown: found.runs.count, of: found.runCount)) {
				ForEach(found.runs) { run in
					let match = RunMatch(run, query: search)
					let failed = !run.ok || run.failedCalls > 0
					let when = "\(AgentIcon.name(run.client, in: store)) · \(run.date.formatted(.relative(presentation: .named)))"
					result(.run(run), title: match.title, snippet: match.snippet, detail: failed ? Text("\(Text("Failed").foregroundStyle(.red)) · \(when)") : Text(when), help: "Open this run in Activity\n\(run.headline)") {
						// Apps' own icons have a margin: a little larger, so they line up with the servers'.
						AgentIcon(id: run.client, size: 25).frame(width: 21, height: 21)
					}
				}
			}
		}
	}

	/// "Tools", or "Tools: 8 of 23" when more match than are listed.
	private func heading(_ name: String, shown: Int, of all: Int) -> String {
		all > shown ? "\(name): \(shown) of \(all.formatted())" : name
	}

	/// Text with what the search matched in it standing out.
	private func marked(_ text: String) -> Text {
		var marked = AttributedString(text)
		for range in Fuzzy.matches(search, in: text) {
			guard let range = Range(range, in: marked) else { continue }
			marked[range].inlinePresentationIntent = .stronglyEmphasized
			marked[range].foregroundColor = .primary
		}
		return Text(marked)
	}

	/// A search result: its icon, what it is with the match marked, a line on where it is, and what
	/// opens on a click.
	private func result<Icon: View>(_ hit: SearchHit, title: String, snippet: String? = nil, detail: Text, help: String, @ViewBuilder icon: () -> Icon) -> some View {
		Button { open(hit) } label: {
			Label {
				VStack(alignment: .leading, spacing: 1) {
					marked(title).lineLimit(snippet == nil ? 2 : 1)
					if let snippet { marked(snippet).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
					detail.font(.caption).foregroundStyle(.secondary).lineLimit(1)
				}
			} icon: {
				icon()
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help(help)
	}

	private func open(_ hit: SearchHit) {
		switch hit {
		case let .page(page): store.go(to: Place(page: page))
		case let .setting(setting): store.go(to: Place(page: setting.page))
		case let .server(server): store.navigate(to: .servers(server.name))
		case let .tool(tool): store.openTool(tool)
		case let .run(run): store.openRun(run)
		}
	}

	/// Nothing matched, or not yet: what was looked through, and where else to look.
	@ViewBuilder private var nothingFound: some View {
		let words = search.trimmingCharacters(in: .whitespaces)
		if store.loadingSearch {
			VStack(spacing: 10) {
				ProgressView().controlSize(.small)
				Text("Searching tools and runs…").font(.callout).foregroundStyle(.secondary)
			}
		} else {
			ContentUnavailableView {
				Label("Nothing matches “\(shortened(words, to: 40))”", systemImage: "magnifyingglass")
			} description: {
				Text(store.daemon.isOnline ? "Not in your servers, their tools, the settings, or the last 500 runs." : "Only pages and settings were searched: Plugboard’s background service is stopped.")
			} actions: {
				VStack(spacing: 10) {
					if store.daemon.isOnline {
						Button("Find New Servers") {
							store.navigate(to: .discover(words))
							clear()
						}
						.help("Search Discover for “\(shortened(words, to: 40))”")
					}
					Button("Clear Search", action: clear).buttonStyle(.link)
				}
			}
			.padding(.horizontal, 12)
		}
	}

	/// The background service at the foot of the sidebar, plainly: its version, and the port agents reach it on.
	private var footer: some View {
		HStack(alignment: .firstTextBaseline, spacing: 7) {
			Circle()
				.fill(store.daemon.isOnline ? Color.green : .secondary)
				.frame(width: 6, height: 6)
				.alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 3 }
			VStack(alignment: .leading, spacing: 1) {
				switch store.daemon {
				case let .online(version):
					Text("Plugboard \(version)")
					if let port = store.endpoint?.port { Text("Port \(String(port))").foregroundStyle(.secondary) }
				case .offline:
					Text("Stopped")
				case .checking:
					Text("Connecting…").foregroundStyle(.secondary)
				}
			}
			.font(.caption)
			Spacer(minLength: 0)
		}
		.padding(.horizontal, 18)
		.padding(.vertical, 12)
	}
}

/// A sidebar icon as System Settings draws them: a white symbol on a small rounded tile of color.
struct SidebarIcon: View {
	let symbol: String
	let tint: Color

	var body: some View {
		Image(systemName: symbol)
			.font(.system(size: 11, weight: .semibold))
			.foregroundStyle(.white)
			.frame(width: 21, height: 21)
			.background(tint.gradient, in: RoundedRectangle(cornerRadius: 5.5, style: .continuous))
	}
}
