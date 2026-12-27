import OSLog
import SwiftUI

/// Something that went wrong, the way a person reads it: what failed, why, and what to do next.
/// Shown as a banner at the bottom of the window, never as a modal alert that blocks work.
struct Problem: Identifiable, Equatable {
	let id = UUID()
	/// What failed, as a short sentence: "Couldn't turn off Linear".
	let title: String
	/// Why, in plain words, when known.
	var detail: String?
	/// A button that tries again or fixes it.
	var action: Action?

	struct Action {
		let label: String
		let run: @MainActor () async -> Void
	}

	static func == (a: Problem, b: Problem) -> Bool { a.id == b.id }
}

/// The app's log, in the system log under dev.plugboard.app (Console.app, or `log stream
/// --predicate 'subsystem == "dev.plugboard.app"'`). Messages are public; values from servers are not.
enum Log {
	static let app = Logger(subsystem: "dev.plugboard.app", category: "app")
	static let daemon = Logger(subsystem: "dev.plugboard.app", category: "daemon")
	static let actions = Logger(subsystem: "dev.plugboard.app", category: "actions")
}

/// Plain words for an error from the daemon, the network, or the plug command.
func describe(_ error: Error) -> String {
	if let error = error as? DaemonError { return error.message }
	if let error = error as? URLError {
		switch error.code {
		case .timedOut: return "Plugboard didn’t answer in time."
		case .cannotConnectToHost, .networkConnectionLost, .cannotFindHost, .notConnectedToInternet: return "Plugboard isn’t running."
		case .cancelled: return "It was cancelled."
		default: return error.localizedDescription
		}
	}
	if error is DecodingError {
		return "Plugboard answered in a way this app doesn’t understand. Update the app and the plug command together."
	}
	return error.localizedDescription
}

/// The bottom banner for a problem: icon, what failed, why, an optional fix, and close. It goes away
/// by itself after a while, but not while the pointer is on it.
struct ProblemBanner: View {
	let problem: Problem
	let dismiss: () -> Void
	@State private var hovering = false

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: 12) {
			Image(systemName: "exclamationmark.triangle.fill")
				.foregroundStyle(.orange)
				.font(.body.weight(.semibold))
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: 2) {
				Text(problem.title).font(.headline).lineLimit(2)
				if let detail = problem.detail, !detail.isEmpty {
					Text(shortened(detail, to: 2_000))
						.font(.callout)
						.foregroundStyle(.secondary)
						.lineLimit(4)
						.textSelection(.enabled)
						.fixedSize(horizontal: false, vertical: true)
				}
			}
			Spacer(minLength: 8)
			if let action = problem.action {
				Button(action.label) {
					dismiss()
					Task { await action.run() }
				}
				.buttonStyle(.bordered)
			}
			Button(action: dismiss) {
				Image(systemName: "xmark").font(.caption.weight(.bold))
			}
			.buttonStyle(.borderless)
			.foregroundStyle(.secondary)
			.help("Dismiss")
			.accessibilityLabel("Dismiss")
		}
		.padding(.horizontal, 16)
		.padding(.vertical, 12)
		.frame(maxWidth: 560)
		// Solid, not glass: its words stay as easy to read over a list as over an empty page.
		.background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
		.overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(.separator, lineWidth: 0.5))
		.shadow(color: .black.opacity(0.18), radius: 18, y: 8)
		.onHover { hovering = $0 }
		// Read it at your pace: the clock stops while the pointer is on the banner.
		.task(id: hovering) {
			guard !hovering else { return }
			try? await Task.sleep(for: .seconds(problem.action == nil ? 6 : 10))
			if !Task.isCancelled { dismiss() }
		}
		.accessibilityElement(children: .contain)
		.accessibilityLabel("\(problem.title). \(problem.detail ?? "")")
		// It shows at the bottom and goes away again, so VoiceOver says it when it comes.
		.onAppear { AccessibilityNotification.Announcement("\(problem.title). \(problem.detail ?? "")").post() }
	}
}

/// A load that failed, in place of what should be there, with a way to try again.
struct LoadFailure: View {
	let title: String
	let detail: String
	let retry: () async -> Void
	@State private var retrying = false

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: 10) {
			Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
			VStack(alignment: .leading, spacing: 2) {
				Text(title).lineLimit(2)
				Text(shortened(detail, to: 2_000)).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
			}
			Spacer(minLength: 8)
			if retrying {
				ProgressView().controlSize(.small)
			} else {
				Button("Try Again") {
					retrying = true
					Task {
						await retry()
						retrying = false
					}
				}
			}
		}
	}
}
