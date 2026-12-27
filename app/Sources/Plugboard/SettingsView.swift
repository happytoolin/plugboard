import ServiceManagement
import SwiftUI

/// Plugboard's settings in one window (⌘,): the same parts the main window's sidebar shows as pages.
struct SettingsView: View {
	var body: some View {
		TabView {
			Form { GeneralSettings() }.formStyle(.grouped).tabItem { Label("General", systemImage: "gearshape") }
			Form { ApprovalSettings() }.formStyle(.grouped).tabItem { Label("Approvals", systemImage: "hand.raised") }
			Form { AgentAccessSettings() }.formStyle(.grouped).tabItem { Label("Agent Access", systemImage: "lock.shield") }
		}
		.frame(width: 560, height: 520)
	}
}

/// A settings page in the main window, laid out as a server's page is: cards in a column. Shown while
/// Plugboard is stopped too, since that is when its logs are wanted.
struct SettingsPage<Content: View>: View {
	let page: Page
	@ViewBuilder let content: Content

	var body: some View {
		Form { content }
			.formStyle(.grouped)
			.blurUnderToolbar()
			.navigationTitle(page.rawValue)
	}
}

/// What a setting is called, and a line on what it does.
private struct SettingLabel: View {
	let title: String
	var detail: String?

	var body: some View {
		VStack(alignment: .leading, spacing: 2) {
			Text(title)
			if let detail {
				Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
			}
		}
	}
}

/// One of several choices, as a row with a radio button: its name, and what it means.
private struct ChoiceRow: View {
	let title: String
	let detail: String
	let chosen: Bool
	var disabled = false
	let choose: () -> Void

	var body: some View {
		Button(action: choose) {
			HStack(alignment: .firstTextBaseline, spacing: 10) {
				Image(systemName: chosen ? "largecircle.fill.circle" : "circle")
					.font(.title3)
					.foregroundStyle(chosen ? AnyShapeStyle(.tint) : AnyShapeStyle(.tertiary))
				SettingLabel(title: title, detail: detail)
				Spacer(minLength: 0)
			}
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.disabled(disabled)
		.accessibilityAddTraits(chosen ? .isSelected : [])
	}
}

/// In place of settings only a running Plugboard knows: why they aren't here, and the way to them.
private struct ServiceNeeded: View {
	@Environment(Store.self) private var store
	/// What is being read, while the first answer is on its way: "Reading the current setting…".
	let reading: String

	var body: some View {
		if store.daemon == .checking || store.startingDaemon {
			HStack(spacing: 10) {
				ProgressView().controlSize(.small)
				Text(store.startingDaemon ? "Starting Plugboard…" : reading).foregroundStyle(.secondary)
			}
		} else if store.plugInstalled {
			LabeledContent {
				Button("Start Plugboard") { Task { await store.startDaemon() } }
			} label: {
				SettingLabel(title: "Plugboard’s background service is stopped", detail: "Start it to see and change this.")
			}
		} else {
			PlugFailureRow(failure: .missing) {}
		}
	}
}

extension Store.DaemonState {
	var isOnline: Bool { if case .online = self { true } else { false } }
}

/// The app itself and its background service: Dock, menu bar, login, and where its files are.
struct GeneralSettings: View {
	@Environment(Store.self) private var store
	@AppStorage(Pref.showInDock) private var showInDock = true
	@AppStorage(Pref.showInMenuBar) private var showInMenuBar = true
	@State private var openAtLogin = SMAppService.mainApp.status == .enabled
	@State private var confirmingRestart = false

	var body: some View {
		Section("App") {
			// One of the two always stays on, or the app could not be reached.
			Toggle(isOn: $showInDock) {
				SettingLabel(title: "Show in Dock", detail: showInMenuBar ? nil : "Stays on while the menu bar icon is off, so you can open Plugboard.")
			}
			.disabled(showInDock && !showInMenuBar)
			Toggle(isOn: $showInMenuBar) {
				SettingLabel(title: "Show in menu bar", detail: showInDock ? "Shows each server’s state, and a raised hand when a request waits for you." : "Stays on while the Dock icon is off, so you can open Plugboard.")
			}
			.disabled(showInMenuBar && !showInDock)
			Toggle(isOn: $openAtLogin) {
				SettingLabel(title: "Open at login", detail: "Requests for your approval pop up only while the app is open.")
			}
		}
		.toggleStyle(.switch)
		.onChange(of: showInDock) { _, show in
			NSApp.setActivationPolicy(show ? .regular : .accessory)
			NSApp.activate()
		}
		.onChange(of: openAtLogin) { _, on in
			do {
				if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
			} catch {
				store.report(on ? "Couldn’t open Plugboard at login" : "Couldn’t stop opening Plugboard at login", describe(error))
				openAtLogin = SMAppService.mainApp.status == .enabled
			}
		}
		Section {
			LabeledContent {
				HStack(spacing: 10) {
					state
					serviceButton
				}
			} label: {
				SettingLabel(title: "Status", detail: store.daemon == .offline ? "Your agents can’t use their servers until it starts." : "Serves your agents, with or without the app open.")
			}
			if let endpoint = store.endpoint, store.daemon.isOnline {
				LabeledContent {
					HStack(spacing: 10) {
						Text(endpoint.absoluteString).font(.callout.monospaced()).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
						CopyButton(value: endpoint.absoluteString, name: "Address")
					}
				} label: {
					SettingLabel(title: "Address")
						.help("Where agents connect over HTTP. The Agents page has the key that goes with it.")
				}
			}
		} header: {
			Text("Background service")
		}
		Section("Files") {
			LabeledContent {
				Button("Open") { Self.open(Paths.config) }.help("Open \(Self.short(Paths.config))")
			} label: {
				SettingLabel(title: "Settings file", detail: "Your servers and rules, as text you can edit.")
			}
			LabeledContent {
				Button("Show in Finder") { Self.open(Paths.logs) }.help("Open \(Self.short(Paths.logs))")
			} label: {
				SettingLabel(title: "Logs", detail: "What the background service did, for finding a problem.")
			}
		}
	}

	@ViewBuilder private var state: some View {
		switch store.daemon {
		case _ where store.startingDaemon:
			ProgressView().controlSize(.small)
			Text("Starting…")
		case let .online(version):
			StatusLabel(text: "Running, version \(version)", color: .green).lineLimit(1).fixedSize()
		case .offline:
			StatusLabel(text: "Stopped", color: .orange, prominent: true)
		case .checking:
			ProgressView().controlSize(.small)
			Text("Checking…")
		}
	}

	@ViewBuilder private var serviceButton: some View {
		switch store.daemon {
		case let .online(version):
			if store.carriesPlug, let newer = PlugInstaller.update(from: version) {
				InstallPlugButton(title: "Update to \(newer)")
			}
			Button("Restart") {
				if store.running.isEmpty { Task { await store.restartDaemon() } } else { confirmingRestart = true }
			}
			.disabled(store.startingDaemon)
			.help("Stop it and start it again, for example after an update")
			.confirmationDialog("Restart Plugboard’s background service?", isPresented: $confirmingRestart) {
				Button("Restart") { Task { await store.restartDaemon() } }
			} message: {
				Text("\(plural(store.running.count, "run")) in progress will stop.")
			}
		case .offline:
			if !store.plugInstalled, store.carriesPlug {
				InstallPlugButton(title: "Install and Start")
			} else {
				Button("Start") { Task { await store.startDaemon() } }.disabled(store.startingDaemon || !store.plugInstalled)
					.help(store.plugInstalled ? "Start it" : "The plug command that starts it isn’t installed")
			}
		case .checking:
			EmptyView()
		}
	}

	/// Open a file or folder, or show where it is when no app opens it (few do .jsonc).
	private static func open(_ url: URL) {
		if !NSWorkspace.shared.open(url) { NSWorkspace.shared.activateFileViewerSelecting([url]) }
	}

	private static func short(_ url: URL) -> String { (url.path(percentEncoded: false) as NSString).abbreviatingWithTildeInPath }
}

/// What happens to calls of tools no rule names, and what the user's earlier answers let through.
struct ApprovalSettings: View {
	@Environment(Store.self) private var store
	@Environment(\.openWindow) private var openWindow
	/// The choice just clicked, until Plugboard has it: the radio button moves at once.
	@State private var choosing: String?

	/// As daemon/src/policy/policy.ts decides: the usual one, then stricter ones, then the loosest.
	private let choices: [(level: String, title: String, detail: String)] = [
		("auto", "Ask before risky tools", "Tools marked as able to delete or overwrite data wait for you. The rest run."),
		("ask", "Ask every time", "Every call waits for you, and is denied after 2 minutes without an answer."),
		("deny", "Block", "Agents can’t use a tool until you allow it."),
		("allow", "Never ask", "Every tool runs at once, even one that deletes."),
	]

	var body: some View {
		if store.daemon.isOnline {
			// What Plugboard decided from the user's answers comes first: it waits for a Keep or a change of mind.
			if !store.learned.isEmpty {
				Section {
					ForEach(store.learned) { rule in
						StandingRow(toolId: rule.toolId, server: rule.server, detail: "allowed for all agents, learned \(rule.date.formatted(.relative(presentation: .named))) from \(AgentIcon.name(rule.client, in: store))") {
							Button("Ask Again") { Task { await store.settle(rule, "undo") } }
								.help("Go back to asking before this tool runs")
							Button("Keep") { Task { await store.settle(rule, "keep") } }
								.help("Leave it allowed, and take it off this list")
						}
					}
				} header: {
					Text("Tools that no longer ask")
				} footer: {
					Text("You approved each of these three times in a row, so it now runs without asking, for every agent. Keep leaves it that way.")
				}
			}
			let grants = store.grants.filter { $0.ends > .now }
			if !grants.isEmpty {
				Section {
					ForEach(grants) { grant in
						StandingRow(toolId: grant.toolId, server: nil, detail: "\(AgentIcon.name(grant.client, in: store)) only, until \(grant.ends.formatted(date: .omitted, time: .shortened))") {
							Button("Stop") { Task { await store.stop(grant) } }
								.help("Ask again the next time \(AgentIcon.name(grant.client, in: store)) uses it")
						}
					}
				} header: {
					Text("Allowed for 8 hours")
				}
			}
		}
		Section {
			if store.daemon.isOnline {
				ForEach(choices, id: \.level) { choice in
					ChoiceRow(title: choice.title, detail: choice.detail, chosen: (choosing ?? store.policyDefault) == choice.level) {
						guard choosing == nil, choice.level != store.policyDefault else { return }
						choosing = choice.level
						Task {
							await store.setDefaultPolicy(choice.level)
							choosing = nil
						}
					}
				}
			} else {
				ServiceNeeded(reading: "Reading the current setting…")
			}
		} header: {
			Text("When an agent uses a tool you haven’t set a rule for")
		}
		if store.daemon.isOnline {
			Section {
				LabeledContent {
					Button("Show Servers") {
						store.navigate(to: .servers(nil))
						openWindow(id: "main")
					}
				} label: {
					SettingLabel(title: "Rules for single tools", detail: "Set on each server’s page. They come before the choice above, as does Read-only.")
				}
			}
		}
	}
}

/// A tool that runs without asking because of the user's earlier answers, with buttons to take it back.
private struct StandingRow<Buttons: View>: View {
	@Environment(Store.self) private var store
	let toolId: String
	let server: String?
	let detail: String
	@ViewBuilder let buttons: () -> Buttons

	var body: some View {
		let server = store.server(forTool: toolId) ?? server.flatMap(store.server(named:))
		HStack(spacing: 12) {
			ServerIcon(name: server?.name ?? self.server ?? "", kind: server?.kind ?? "http", size: 28)
			VStack(alignment: .leading, spacing: 2) {
				Text(Readable.tool(toolId)).help(toolId)
				Text([server?.displayName ?? self.server, detail].compactMap(\.self).joined(separator: " · "))
					.font(.callout)
					.foregroundStyle(.secondary)
			}
			.accessibilityElement(children: .combine)
			Spacer(minLength: 12)
			HStack(spacing: 8) { buttons() }
		}
		.contextMenu { Button("Copy Tool ID") { copy(toolId) } }
	}
}

/// Whether agents may change Plugboard's settings through its own tools. Only the app changes this.
struct AgentAccessSettings: View {
	@Environment(Store.self) private var store

	/// As daemon/src/manage/changes.ts tells the two kinds of change apart.
	private let choices: [(mode: String, title: String, detail: String)] = [
		("open", "Ask before agents get more access", "Adding a server or allowing a tool waits for you. Turning off or blocking something doesn’t."),
		("ask", "Ask before every change", "Nothing changes until you approve it, not even turning something off."),
		("locked", "Don’t allow changes", "Agents can still read the settings. The tools that change them are hidden."),
	]

	var body: some View {
		Section {
			if !store.daemon.isOnline {
				ServiceNeeded(reading: "Reading the current setting…")
			} else if store.agentChanges == nil {
				// It answered, without saying: a service from before this setting, still running after an update.
				LabeledContent {
					Button("Restart Plugboard") { Task { await store.restartDaemon() } }.disabled(store.startingDaemon)
				} label: {
					SettingLabel(title: "The background service is older than this app", detail: "It doesn’t have this setting yet. Restarting it loads the version you installed last.")
				}
			}
			if store.daemon != .offline {
				ForEach(choices, id: \.mode) { choice in
					ChoiceRow(title: choice.title, detail: choice.detail, chosen: store.agentChanges == choice.mode, disabled: store.agentChanges == nil || !store.daemon.isOnline) {
						Task { await store.setAgentChanges(choice.mode) }
					}
				}
			}
		} header: {
			VStack(alignment: .leading, spacing: 2) {
				Text("When an agent wants to change Plugboard")
				Text("Agents can add servers, turn tools on or off, and set rules, just as you can here.")
					.font(.callout)
					.fontWeight(.regular)
					.foregroundStyle(.secondary)
			}
		} footer: {
			Text("Agents can’t change this. Choosing a less strict option asks for Touch ID or your password.")
		}
	}
}
