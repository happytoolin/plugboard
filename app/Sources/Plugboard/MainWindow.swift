import SwiftUI

struct MainWindow: View {
	@Environment(Store.self) private var store

	var body: some View {
		@Bindable var store = store
		NavigationSplitView {
			List(Page.allCases, selection: $store.section) { item in
				Label(item.rawValue, systemImage: item.symbol)
					.badge(badge(for: item))
			}
			.navigationSplitViewColumnWidth(min: 170, ideal: 190, max: 240)
			.safeAreaInset(edge: .bottom) { daemonFooter }
		} detail: {
			switch store.daemon {
			case .checking:
				ProgressView()
			case .offline:
				DaemonOffline()
			case .online:
				switch store.section ?? .servers {
				case .servers: NavigationStack(path: $store.serverPath) { ServersView() }
				case .activity: ActivityView()
				case .agents: AgentsView()
				case .discover: DiscoverView()
				}
			}
		}
		.toolbar {
			ToolbarItem(placement: .primaryAction) {
				Button {
					Task { await store.refresh() }
				} label: {
					Label("Refresh", systemImage: "arrow.clockwise")
				}
				.help("Reconnect and reload every server’s tools")
				.disabled(store.daemon == .offline || store.refreshing)
			}
		}
		.alert("Plugboard", isPresented: Binding(get: { store.alert != nil }, set: { if !$0 { store.alert = nil } })) {
			Button("OK") { store.alert = nil }
		} message: {
			Text(store.alert ?? "")
		}
	}

	private func badge(for section: Page) -> Int {
		switch section {
		case .servers: store.needsUser.count
		case .activity: store.activity.prefix(10).filter { !$0.ok || $0.failedCalls > 0 }.count
		case .agents, .discover: 0
		}
	}

	private var daemonFooter: some View {
		HStack(spacing: 8) {
			Circle()
				.fill(store.daemon == .offline ? Color.secondary : .green)
				.frame(width: 8, height: 8)
			VStack(alignment: .leading, spacing: 0) {
				switch store.daemon {
				case let .online(version):
					Text("Running").font(.caption.weight(.medium))
					Text("v\(version) · port \(String(store.endpoint?.port ?? 4777))").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
				case .offline:
					Text("Not running").font(.caption.weight(.medium))
				case .checking:
					Text("Checking…").font(.caption)
				}
			}
			Spacer()
			if store.refreshing { ProgressView().controlSize(.mini) }
		}
		.padding(10)
		.background(.background.secondary, in: RoundedRectangle(cornerRadius: 10))
		.padding(10)
	}
}

struct DaemonOffline: View {
	@Environment(Store.self) private var store

	var body: some View {
		ContentUnavailableView {
			Label("Plugboard isn't running", systemImage: "powerplug")
		} description: {
			Text("The daemon connects your MCP servers and serves your agents. It starts at login once installed.")
		} actions: {
			Button(store.startingDaemon ? "Starting…" : "Start Plugboard") {
				Task { await store.startDaemon() }
			}
			.buttonStyle(.borderedProminent)
			.disabled(store.startingDaemon)
		}
	}
}
