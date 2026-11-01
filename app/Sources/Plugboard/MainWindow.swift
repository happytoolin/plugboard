import SwiftUI

struct MainWindow: View {
	@Environment(Store.self) private var store
	@Environment(\.openSettings) private var openSettings

	var body: some View {
		@Bindable var store = store
		NavigationSplitView {
			List(Page.allCases, selection: Binding(get: { store.section }, set: { if let page = $0 { store.go(to: Place(page: page)) } })) { item in
				Label(item.rawValue, systemImage: item.symbol)
					.badge(badge(for: item))
			}
			.navigationSplitViewColumnWidth(min: 170, ideal: 190, max: 240)
			.safeAreaInset(edge: .bottom) { daemonFooter }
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
		.onChange(of: store.settingsRequested) { _, requested in
			guard requested else { return }
			store.settingsRequested = false
			openSettings()
		}
	}

	private func badge(for section: Page) -> Int {
		switch section {
		case .servers: store.needsUser.count
		case .activity: store.activity.prefix(10).filter { !$0.ok || $0.failedCalls > 0 }.count
		case .agents, .discover: 0
		}
	}

	/// The daemon's state, plain at the foot of the sidebar (no card on the sidebar's material).
	private var daemonFooter: some View {
		HStack(spacing: 8) {
			Circle()
				.fill(store.daemon == .offline ? Color.secondary : .green)
				.frame(width: 7, height: 7)
			VStack(alignment: .leading, spacing: 0) {
				switch store.daemon {
				case let .online(version):
					Text("Plugboard is running").font(.caption.weight(.medium))
					Text(store.endpoint?.port.map { "v\(version) · port \(String($0))" } ?? "v\(version)").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
				case .offline:
					Text("Not running").font(.caption.weight(.medium))
				case .checking:
					Text("Checking…").font(.caption)
				}
			}
			Spacer()
		}
		.padding(.horizontal, 18)
		.padding(.vertical, 12)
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
