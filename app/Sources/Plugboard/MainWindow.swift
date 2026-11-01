import SwiftUI

struct MainWindow: View {
	@Environment(Store.self) private var store
	/// The sidebar's search, as in System Settings: it narrows the pages by name and by what's on them.
	@State private var search = ""

	var body: some View {
		@Bindable var store = store
		NavigationSplitView {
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
					switch store.section ?? .servers {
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
			if !store.approvals.isEmpty {
				ToolbarItem(placement: .primaryAction) {
					Button { ApprovalPanel.shared.show() } label: {
						Label("\(plural(store.approvals.count, "request")) waiting", systemImage: "hand.raised.fill")
					}
					.help("Calls waiting for your answer")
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
		List(selection: Binding(get: { store.section }, set: { if let page = $0 { store.go(to: Place(page: page)) } })) {
			if search.isEmpty {
				Section { header }
			}
			if !found(setting: false).isEmpty {
				Section {
					ForEach(found(setting: false)) { row($0) }
				}
			}
			if !found(setting: true).isEmpty {
				Section {
					ForEach(found(setting: true)) { row($0) }
				}
			}
		}
		.listStyle(.sidebar)
		.overlay {
			if !search.isEmpty && found(setting: false).isEmpty && found(setting: true).isEmpty {
				Text("No Results").foregroundStyle(.secondary)
			}
		}
	}

	/// The pages of one group that match the search.
	private func found(setting: Bool) -> [Page] {
		let words = search.trimmingCharacters(in: .whitespaces).lowercased()
		return Page.allCases.filter { page in
			page.isSetting == setting && (words.isEmpty || page.rawValue.lowercased().contains(words) || page.keywords.contains { $0.contains(words) })
		}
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
		case .agents, .discover, .general, .approvals, .access: 0
		}
	}

	/// Plugboard itself at the top of the sidebar, as System Settings shows your account: its icon,
	/// whether it runs, and where agents reach it. Clicking it opens General.
	private var header: some View {
		Button {
			store.go(to: Place(page: .general))
		} label: {
			HStack(spacing: 10) {
				Image(nsImage: NSApp.applicationIconImage)
					.resizable()
					.frame(width: 38, height: 38)
				VStack(alignment: .leading, spacing: 1) {
					Text("Plugboard").font(.headline)
					HStack(spacing: 5) {
						Circle()
							.fill(store.daemon == .offline ? Color.secondary : .green)
							.frame(width: 6, height: 6)
						Text(status).font(.caption).foregroundStyle(.secondary).lineLimit(1)
					}
				}
				Spacer(minLength: 0)
			}
			.padding(.vertical, 4)
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help("General settings")
	}

	private var status: String {
		switch store.daemon {
		case let .online(version): store.endpoint?.port.map { "Running · v\(version) · port \(String($0))" } ?? "Running · v\(version)"
		case .offline: "Not running"
		case .checking: "Checking…"
		}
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
