import SwiftUI

struct MainWindow: View {
	@Environment(Store.self) private var store
	// PLUGBOARD_SECTION=activity opens on Activity (used with PLUGBOARD_SNAPSHOT).
	@State private var section: Section? = ProcessInfo.processInfo.environment["PLUGBOARD_SECTION"] == "activity" ? .activity : .servers

	enum Section: String, CaseIterable, Identifiable {
		case servers = "Servers"
		case activity = "Activity"
		var id: Self { self }
		var symbol: String { self == .servers ? "server.rack" : "clock" }
	}

	var body: some View {
		NavigationSplitView {
			List(Section.allCases, selection: $section) { item in
				Label(item.rawValue, systemImage: item.symbol)
					.badge(item == .servers ? store.needsUser.count : 0)
			}
			.navigationSplitViewColumnWidth(min: 150, ideal: 170, max: 220)
		} detail: {
			switch store.daemon {
			case .checking:
				ProgressView()
			case .offline:
				DaemonOffline()
			case .online:
				if section == .activity { ActivityList() } else { ServerList() }
			}
		}
		.toolbar {
			ToolbarItem {
				Button {
					Task { await store.refresh() }
				} label: {
					Label("Refresh", systemImage: "arrow.clockwise")
				}
				.help("Reload every server's tools")
				.disabled(store.daemon == .offline || store.refreshing)
			}
		}
		.alert("Plugboard", isPresented: Binding(get: { store.alert != nil }, set: { if !$0 { store.alert = nil } })) {
			Button("OK") { store.alert = nil }
		} message: {
			Text(store.alert ?? "")
		}
	}
}

struct StatusDot: View {
	let color: NSColor
	var body: some View {
		Circle().fill(Color(nsColor: color)).frame(width: 8, height: 8)
	}
}

struct ServerList: View {
	@Environment(Store.self) private var store

	var body: some View {
		List(store.servers) { server in
			ServerRow(server: server)
		}
		.navigationTitle("Servers")
		.navigationSubtitle("\(store.readyCount) of \(store.enabledServers.count) ready")
	}
}

struct ServerRow: View {
	@Environment(Store.self) private var store
	let server: Server
	@State private var askingSecret = false

	var body: some View {
		HStack(spacing: 10) {
			StatusDot(color: server.statusColor)
			VStack(alignment: .leading, spacing: 2) {
				HStack(spacing: 6) {
					Text(server.name).fontWeight(.medium)
					if server.readOnly {
						Image(systemName: "lock.fill").font(.caption2).foregroundStyle(.secondary).help("Read-only: only tools the server marks read-only can run")
					}
				}
				Text(server.note ?? server.message.map { $0.prefix(1).uppercased() + $0.dropFirst() } ?? (server.kind == "stdio" ? "Local server" : "Remote server"))
					.font(.callout)
					.foregroundStyle(.secondary)
					.lineLimit(1)
			}
			Spacer()
			if store.signingIn.contains(server.name) {
				ProgressView().controlSize(.small)
				Text("Waiting for the browser…").foregroundStyle(.secondary)
			} else if server.canSignIn {
				Button(server.status == "auth-expired" ? "Sign In Again" : "Sign In") {
					Task { await store.signIn(server.name) }
				}
			} else if server.status == "needs-secret" {
				Button("Set Secret…") { askingSecret = true }
			} else {
				Text(server.statusText).foregroundStyle(.secondary).monospacedDigit()
			}
		}
		.padding(.vertical, 4)
		.opacity(server.enabled ? 1 : 0.5)
		.contextMenu {
			if let fix = server.fix {
				Button("Copy “\(fix)”") { copy(fix) }
			}
			Button("Copy Name") { copy(server.name) }
		}
		.sheet(isPresented: $askingSecret) {
			SecretSheet(server: server)
		}
	}
}

struct SecretSheet: View {
	@Environment(Store.self) private var store
	@Environment(\.dismiss) private var dismiss
	let server: Server
	@State private var value = ""
	@State private var saving = false

	private var name: String { server.missingSecrets?.first ?? "" }

	var body: some View {
		Form {
			Section {
				SecureField(name, text: $value)
			} header: {
				Text("\(server.name) needs \(name)")
			} footer: {
				Text("Stored in Plugboard's vault, encrypted with a key in your login keychain.")
			}
		}
		.formStyle(.grouped)
		.frame(width: 380)
		.toolbar {
			ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
			ToolbarItem(placement: .confirmationAction) {
				Button("Save") {
					saving = true
					Task {
						await store.setSecret(name, value: value)
						dismiss()
					}
				}
				.disabled(value.isEmpty || saving)
			}
		}
	}
}

struct ActivityList: View {
	@Environment(Store.self) private var store

	var body: some View {
		Group {
			if store.activity.isEmpty {
				ContentUnavailableView("Nothing has run yet", systemImage: "clock", description: Text("Scripts and calls from your agents show up here."))
			} else {
				List(store.activity) { run in
					HStack(alignment: .top, spacing: 10) {
						Image(systemName: run.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
							.foregroundStyle(run.ok ? .green : .red)
						VStack(alignment: .leading, spacing: 2) {
							Text(run.summary).font(.system(.body, design: .monospaced)).lineLimit(1)
							let failed = run.calls.filter { !$0.ok }.count
							(Text("\(run.client) · \(run.calls.count) \(run.calls.count == 1 ? "call" : "calls")")
								+ Text(failed > 0 ? ", \(failed) failed" : "").foregroundStyle(.orange)
								+ Text(" · \(run.date, format: .relative(presentation: .named))"))
								.font(.callout)
								.foregroundStyle(.secondary)
							if let error = run.error {
								Text(error).font(.callout).foregroundStyle(.red).lineLimit(2)
							}
						}
						Spacer()
						Text(Duration.milliseconds(run.durationMs), format: .units(allowed: [.seconds, .milliseconds], width: .narrow, maximumUnitCount: 1))
							.foregroundStyle(.secondary)
							.monospacedDigit()
					}
					.padding(.vertical, 4)
					.contextMenu {
						if let trace = run.traceId {
							Button("Copy “plug trace show \(trace.prefix(8))”") { copy("plug trace show \(trace.prefix(8))") }
						}
						Button("Copy Script") { copy(run.code) }
					}
				}
			}
		}
		.navigationTitle("Activity")
	}
}

struct DaemonOffline: View {
	@Environment(Store.self) private var store

	var body: some View {
		ContentUnavailableView {
			Label("Plugboard isn't running", systemImage: "powerplug")
		} description: {
			Text("The daemon connects your MCP servers and serves your agents.")
		} actions: {
			Button(store.startingDaemon ? "Starting…" : "Start Plugboard") {
				Task { await store.startDaemon() }
			}
			.disabled(store.startingDaemon)
		}
	}
}

@MainActor func copy(_ text: String) {
	NSPasteboard.general.clearContents()
	NSPasteboard.general.setString(text, forType: .string)
}
