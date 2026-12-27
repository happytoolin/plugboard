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
			Sidebar(search: search)
				.searchable(text: $search, placement: .sidebar, prompt: "Search")
				.navigationSplitViewColumnWidth(min: 200, ideal: 220, max: 280)

		} detail: {
			Group {
				switch store.daemon {
				case .checking:
					ProgressView()
				case .offline:
					DaemonOffline()
				case .online:
					switch store.section ?? .overview {
					case .overview: OverviewView()
					case .servers: ServersView()
					case .activity: ActivityView()
					case .agents: AgentsView()
					case .discover: DiscoverView()
					case .general: SettingsPage(page: .general) { GeneralSettings() }
					case .approvals: SettingsPage(page: .approvals) { ApprovalSettings() }
					case .access: SettingsPage(page: .access) { AgentAccessSettings() }
					}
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
	}

	private var list: some View {
		List(selection: Binding(get: { store.section }, set: { if let page = $0 { store.go(to: Place(page: page)) } })) {
			if search.trimmingCharacters(in: .whitespaces).isEmpty {
				Section {
					ForEach(Page.allCases.filter { !$0.isSetting }) { row($0) }
				}
				Section {
					ForEach(Page.allCases.filter(\.isSetting)) { row($0) }
				}
			} else {
				results
			}
		}
		.overlay {
			if !search.trimmingCharacters(in: .whitespaces).isEmpty && found.isEmpty {
				ContentUnavailableView.search(text: search)
			}
		}
		.listStyle(.sidebar)
	}

	/// One page: its icon on a colored tile, its name, and a count when something needs you there.
	private func row(_ page: Page) -> some View {
		Label {
			Text(page.rawValue)
		} icon: {
			SidebarIcon(symbol: page.symbol, tint: page.tint)
		}
		.badge(badge(for: page))
		.tag(page)
	}

	private func badge(for section: Page) -> Int {
		switch section {
		case .servers: store.needsUser.count
		case .activity: store.activity.prefix(10).filter { !$0.ok || $0.failedCalls > 0 }.count
		case .overview, .agents, .discover, .general, .approvals, .access: 0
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
					result(title: setting.title, detail: setting.page.rawValue) {
						SidebarIcon(symbol: setting.page.symbol, tint: setting.page.tint)
					} open: {
						store.go(to: Place(page: setting.page))
					}
				}
			}
		}
		if !found.servers.isEmpty {
			Section("Servers") {
				ForEach(found.servers) { server in
					result(title: server.displayName, detail: server.note ?? server.statusText) {
						ServerIcon(name: server.name, kind: server.kind, size: 21)
					} open: {
						store.navigate(to: .servers(server.name))
					}
				}
			}
		}
		if !found.tools.isEmpty {
			Section(found.toolCount > found.tools.count ? "Tools · \(found.toolCount)" : "Tools") {
				ForEach(found.tools) { tool in
					result(title: tool.title ?? tool.name, detail: tool.summary.isEmpty ? store.title(of: tool.server) : "\(store.title(of: tool.server)) · \(tool.summary)") {
						ServerIcon(name: tool.server, kind: store.server(named: tool.server)?.kind ?? "http", size: 21)
					} open: {
						store.openTool(tool)
					}
				}
			}
		}
		if !found.runs.isEmpty {
			Section(found.runCount > found.runs.count ? "Runs · \(found.runCount)" : "Runs") {
				ForEach(found.runs) { run in
					result(title: run.headline, detail: "\(run.ok && run.failedCalls == 0 ? "" : "failed · ")\(run.client) · \(run.date.formatted(.relative(presentation: .named)))") {
						SidebarIcon(symbol: run.ok && run.failedCalls == 0 ? "checkmark" : "exclamationmark", tint: run.ok && run.failedCalls == 0 ? .green : .red)
					} open: {
						store.openRun(run)
					}
				}
			}
		}
	}

	/// A search result: its icon, what it is, a line on where it is, and what opens on a click.
	private func result<Icon: View>(title: String, detail: String, @ViewBuilder icon: () -> Icon, open: @escaping () -> Void) -> some View {
		Button(action: open) {
			Label {
				VStack(alignment: .leading, spacing: 1) {
					Text(title).lineLimit(1)
					Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
				}
			} icon: {
				icon()
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help(detail)
	}

	/// The daemon at the foot of the sidebar, plainly: its version, and the port agents reach it on.
	private var footer: some View {
		HStack(alignment: .firstTextBaseline, spacing: 7) {
			Circle()
				.fill(store.daemon == .offline ? Color.secondary : .green)
				.frame(width: 6, height: 6)
				.alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 3 }
			VStack(alignment: .leading, spacing: 1) {
				switch store.daemon {
				case let .online(version):
					Text("Plugboard \(version)")
					if let port = store.endpoint?.port { Text("Port \(String(port))").foregroundStyle(.secondary) }
				case .offline:
					Text("Not running")
				case .checking:
					Text("Checking…").foregroundStyle(.secondary)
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

struct DaemonOffline: View {
	@Environment(Store.self) private var store

	var body: some View {
		ContentUnavailableView {
			Label {
				Text("Plugboard isn't running")
			} icon: {
				Image(nsImage: Mark.unplugged).resizable().frame(width: 44, height: 44)
			}
		} description: {
			Text("It connects your MCP servers and serves your agents.")
		} actions: {
			Button(store.startingDaemon ? "Starting…" : "Start Plugboard") {
				Task { await store.startDaemon() }
			}
			.buttonStyle(.borderedProminent)
			.disabled(store.startingDaemon)
		}
	}
}
