import AppKit
import SwiftUI

/// Why the plug command couldn't do its work, told apart so each case gets the words that are true
/// for it and the button that solves it. Trying again only helps with `failed`.
enum PlugFailure: Error, Equatable {
	/// There is no plug where the app looks (Paths.plug).
	case missing
	/// macOS won't run it: a download nobody has allowed yet.
	case blocked
	/// It is there but doesn't start: the wrong kind of Mac, or a damaged file.
	case damaged
	/// It answered in a way this app can't read: the two are different versions.
	case mismatch
	/// It ran, and said what went wrong.
	case failed(String)

	/// `runPlug` marks the cases plug itself can't report with a code (see `PlugResult.code`).
	init(_ error: Error) {
		switch (error as? DaemonError)?.code {
		case PlugResult.Code.missing: self = .missing
		case PlugResult.Code.blocked: self = .blocked
		case PlugResult.Code.damaged: self = .damaged
		default: self = error is DecodingError ? .mismatch : .failed(describe(error))
		}
	}

	/// Nothing that needs plug can work until this is solved.
	var stopsPlug: Bool {
		switch self {
		case .missing, .blocked, .damaged: true
		case .mismatch, .failed: false
		}
	}

	var title: String {
		switch self {
		case .missing: "The plug command isn’t installed"
		case .blocked: "macOS stopped the plug command"
		case .damaged: "The plug command won’t start"
		case .mismatch: "This app and plug are different versions"
		case .failed: "Couldn’t check your agents"
		}
	}

	/// Why it matters, and what the button does; with `inTerminal`, what to do in an app that carries no plug.
	func detail(inTerminal: Bool) -> String {
		guard inTerminal || command == nil else {
			switch self {
			case .damaged: return "Agents reach Plugboard through it. Installing it again usually fixes this."
			case .mismatch: return "The app can’t read what plug answered. Install the one that came with this app."
			default: return "Agents reach Plugboard through it."
			}
		}
		return detail
	}

	var detail: String {
		switch self {
		case .missing: "Agents reach Plugboard through it. To install it, run this in Terminal, in the Plugboard folder, then come back here:"
		case .blocked: "It does this with downloads from developers it doesn’t know. Allow plug in System Settings, under Privacy & Security, then come back here."
		case .damaged: "Installing it again usually fixes this. Run this in Terminal, in the Plugboard folder, then come back here:"
		case .mismatch: "The app can’t read what plug answered. Install both again from the same Plugboard folder, in Terminal:"
		case let .failed(message): file.map { "Plugboard isn’t allowed to read \(($0.path(percentEncoded: false) as NSString).abbreviatingWithTildeInPath). Allow it for your user, then try again." } ?? (message.isEmpty ? "The plug command stopped without saying why." : message)
		}
	}

	/// The file a "permission denied" is about: the text is Node's, for programmers.
	var file: URL? {
		guard case let .failed(message) = self, message.contains("EACCES") || message.contains("EPERM"), let match = message.firstMatch(of: /open '([^']+)'/) else { return nil }
		return URL(filePath: String(match.output.1))
	}

	/// What to run in Terminal to solve it (README, "Install").
	var command: String? {
		switch self {
		case .missing, .damaged: "cd daemon && bun run install-local"
		case .mismatch: "cd daemon && bun run install-local && ../app/build.sh --install"
		case .blocked, .failed: nil
		}
	}
}

/// A failure of the plug command, in place of what it should have listed, with the way out of it.
struct PlugFailureRow: View {
	@Environment(Store.self) private var store
	let failure: PlugFailure
	let retry: () async -> Void
	@State private var retrying = false

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: 10) {
			Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).accessibilityHidden(true)
			VStack(alignment: .leading, spacing: 4) {
				Text(failure.title).font(.headline)
				Text(shortened(failure.detail(inTerminal: !store.carriesPlug), to: 2_000))
					.font(.callout)
					.foregroundStyle(.secondary)
					.textSelection(.enabled)
					.fixedSize(horizontal: false, vertical: true)
				if !store.carriesPlug, let command = failure.command { TerminalCommand(command: command).padding(.top, 4) }
			}
			Spacer(minLength: 8)
			switch failure {
			case .blocked:
				Button("Open Privacy & Security") { PlugFailure.openPrivacySettings() }
			case .failed:
				if let file = failure.file { Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([file]) } }
				Button(retrying ? "Trying…" : "Try Again") {
					retrying = true
					Task {
						await retry()
						retrying = false
					}
				}
				.disabled(retrying)
			case .missing, .damaged, .mismatch:
				if store.carriesPlug { InstallPlugButton(title: failure == .missing ? "Install" : "Install Again") }
			}
		}
		.padding(.vertical, 4)
	}
}

/// Installs the plug the app carries, and starts Plugboard with it.
struct InstallPlugButton: View {
	@Environment(Store.self) private var store
	var title = "Install"

	var body: some View {
		Button(store.installingPlug ? "Installing…" : title) { Task { await store.installPlug() } }
			.buttonStyle(.borderedProminent)
			.disabled(store.installingPlug)
			.help("Puts plug in ~/.local/bin and starts Plugboard, now and when you log in")
	}
}

extension PlugFailure {
	@MainActor static func openPrivacySettings() {
		guard let url = URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Security") else { return }
		NSWorkspace.shared.open(url)
	}
}

/// A command to run in Terminal, as it is typed, with a button that copies it.
struct TerminalCommand: View {
	let command: String

	var body: some View {
		HStack(spacing: 10) {
			Text(command)
				.font(.callout.monospaced())
				.textSelection(.enabled)
				.fixedSize(horizontal: false, vertical: true)
			CopyButton(value: command, name: "Command")
		}
		.padding(.leading, 10)
		.padding([.vertical, .trailing], 5)
		.background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
	}
}

/// Copies a value, and says so for a moment.
struct CopyButton: View {
	let value: String
	/// What is copied, for the tooltip and VoiceOver: "Copy Command".
	let name: String
	/// A bare symbol, beside a value on a quiet row.
	var iconOnly = false
	@State private var copied = false

	var body: some View {
		if iconOnly { button.labelStyle(.iconOnly).buttonStyle(.borderless) } else { button }
	}

	private var button: some View {
		Button {
			copy(value)
			copied = true
			Task {
				try? await Task.sleep(for: .seconds(1.5))
				copied = false
			}
		} label: {
			Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
				.contentTransition(.symbolEffect(.replace))
		}
		.fixedSize()
		.help("Copy \(name)")
		.accessibilityLabel(copied ? "Copied" : "Copy \(name)")
	}
}
