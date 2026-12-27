import SwiftUI

/// The window before Plugboard's background service has answered. Most of the time that takes a
/// blink, so nothing shows at first; then what it waits for; and when it drags on, what to do.
struct ServiceChecking: View {
	private enum Wait { case blink, short, long }
	@Environment(Store.self) private var store
	@State private var wait = Wait.blink

	var body: some View {
		let long = !store.startingDaemon && (wait == .long || Gallery.hooks?.slow == true)
		VStack(spacing: 10) {
			ProgressView().controlSize(.large).padding(.bottom, 6)
			Text(long ? "Plugboard is taking a while to answer" : store.startingDaemon ? "Restarting Plugboard…" : "Connecting to Plugboard…").font(.title3.weight(.semibold))
			Text(long ? "Its background service may be stuck, and then your agents wait too. Restarting it usually helps." : "Waiting for its background service to answer.")
				.foregroundStyle(.secondary)
				.multilineTextAlignment(.center)
				.fixedSize(horizontal: false, vertical: true)
				.frame(maxWidth: 380)
			if long {
				HStack(spacing: 10) {
					Button("Open Logs") { NSWorkspace.shared.open(Paths.logs) }
					Button("Restart Plugboard") { Task { await store.restartDaemon() } }
						.buttonStyle(.borderedProminent)
				}
				.padding(.top, 8)
			}
		}
		.padding(24)
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.opacity(wait == .blink ? 0 : 1)
		.animation(Motion.quick, value: wait)
		.task {
			try? await Task.sleep(for: .milliseconds(300))
			if Task.isCancelled { return }
			wait = .short
			try? await Task.sleep(for: .seconds(5))
			if !Task.isCancelled { wait = .long }
		}
	}
}

/// The window while Plugboard's background service is stopped: what that means for the agents, and
/// Start. When the plug command that would start it is missing, a button that installs it instead: for
/// someone who only has the app, this is the first thing they see.
struct ServiceStopped: View {
	@Environment(Store.self) private var store

	var body: some View {
		if store.startingDaemon {
			ContentUnavailableView {
				Label { Text("Starting Plugboard…") } icon: { ProgressView().controlSize(.large) }
			} description: {
				Text("Your agents can use their servers again in a moment.")
			}
		} else if store.plugInstalled {
			ContentUnavailableView {
				Label { Text("Plugboard’s background service is stopped") } icon: { mark }
			} description: {
				Text("Your agents can’t use their MCP servers until it starts.")
			} actions: {
				HStack(spacing: 10) {
					Button("Open Logs") { NSWorkspace.shared.open(Paths.logs) }
						.help("What it did before it stopped")
					Button("Start Plugboard") { Task { await store.startDaemon() } }
						.buttonStyle(.borderedProminent)
						.keyboardShortcut(.defaultAction)
				}
				.fixedSize()
			}
		} else if store.carriesPlug {
			ContentUnavailableView {
				Label { Text("One thing to install") } icon: { mark }
			} description: {
				Text("Plugboard connects your MCP servers in the background, so your agents can use them even when this window is closed. That part is a command called plug.")
			} actions: {
				VStack(spacing: 10) {
					InstallPlugButton(title: "Install and Start").controlSize(.large).keyboardShortcut(.defaultAction)
					Text("It goes in ~/.local/bin and starts when you log in.").font(.callout).foregroundStyle(.secondary)
				}
			}
		} else {
			ContentUnavailableView {
				Label { Text("Install the plug command to start") } icon: { mark }
			} description: {
				Text("It runs Plugboard in the background, and it isn’t on this Mac. In Terminal, in the Plugboard folder, run:")
			} actions: {
				VStack(spacing: 12) {
					if let command = PlugFailure.missing.command { TerminalCommand(command: command) }
					Text("This window goes on by itself once it’s there.").font(.callout).foregroundStyle(.secondary)
				}
			}
		}
	}

	private var mark: some View {
		Image(nsImage: Mark.unplugged).resizable().frame(width: 44, height: 44)
	}
}
