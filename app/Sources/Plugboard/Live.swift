import SwiftUI

/// A script or call running now (`/api/running`).
struct LiveRun: Decodable, Sendable, Equatable, Identifiable {
	let id: String
	let kind: String
	let client: String
	let startedAt: Double
	let done: Int
	let failed: Int
	let calls: [Call]

	struct Call: Decodable, Sendable, Equatable {
		let tool: String
		let startedAt: Double
	}

	var date: Date { Date(timeIntervalSince1970: startedAt / 1000) }

	/// What it is doing, in words: the call in flight (and how many more), or how far a script got.
	var doing: String {
		let current = calls.first.map { Readable.tool($0.tool) }
		if kind == "call" { return current ?? "Call" }
		let progress = done > 0 ? "\(plural(done, "call")) done" : nil
		let now = current.map { calls.count > 1 ? "\($0) and \(calls.count - 1) more" : $0 }
		return [now, progress].compactMap { $0 }.joined(separator: " · ").nonEmpty ?? "Script starting"
	}
}

struct RunningList: Decodable, Sendable {
	let version: Int
	let runs: [LiveRun]
}

private extension String {
	var nonEmpty: String? { isEmpty ? nil : self }
}

/// Tokens from characters: about four to a token, as the daemon counts them.
func tokens(_ chars: Double) -> String {
	let value = max(0, chars / 4)
	switch value {
	case 1_000_000...: return "≈\((value / 1_000_000).formatted(.number.precision(.fractionLength(1))))M"
	case 1_000...: return "≈\((value / 1_000).formatted(.number.precision(.fractionLength(value < 10_000 ? 1 : 0))))k"
	default: return "≈\(Int(value.rounded()))"
	}
}

/// A size, short: "819 B", "4 KB", "1.2 MB".
func bytes(_ count: Double) -> String {
	let value = max(0, count.isFinite ? count : 0)
	if value < 1000 { return "\(Int(value)) B" }
	return ByteCountFormatter.string(fromByteCount: Int64(value), countStyle: .file)
}

// MARK: - Running now

/// One slim line while agents work: how many runs, and what the first ones are doing, with their time
/// going up. A click lists them all. Gone when nothing runs.
struct RunningStrip: View {
	@Environment(Store.self) private var store
	@State private var open = false

	var body: some View {
		let runs = store.running
		if !runs.isEmpty {
			VStack(alignment: .leading, spacing: 6) {
				Button { withAnimation(Motion.quick) { open.toggle() } } label: {
					TimelineView(.periodic(from: .now, by: 1)) { context in
						HStack(spacing: 8) {
							ProgressView().controlSize(.mini)
							Text("\(runs.count) running").fontWeight(.semibold)
							Text(runs.prefix(2).map { "\($0.doing), \(elapsed($0.date, context.date))" }.joined(separator: "  ·  "))
								.foregroundStyle(.secondary)
								.lineLimit(1)
								.truncationMode(.tail)
							Spacer(minLength: 8)
							Image(systemName: "chevron.down")
								.font(.caption.weight(.semibold))
								.foregroundStyle(.secondary)
								.rotationEffect(.degrees(open ? 180 : 0))
						}
					}
					.font(.callout)
					.padding(.horizontal, 12)
					.padding(.vertical, 7)
					.background(Color.accentColor.opacity(0.1), in: Capsule())
					.overlay(Capsule().strokeBorder(Color.accentColor.opacity(0.25)))
					.contentShape(Capsule())
				}
				.buttonStyle(.plain)
				.help(open ? "Hide the list" : "List what is running")
				if open {
					TimelineView(.periodic(from: .now, by: 1)) { context in
						VStack(alignment: .leading, spacing: 4) {
							ForEach(runs) { run in
								HStack(spacing: 8) {
									AgentIcon(id: run.client, size: 14)
									if let tool = run.calls.first?.tool, let server = store.server(forTool: tool) {
										ServerIcon(name: server.name, kind: server.kind, size: 14)
									}
									Text(run.doing).lineLimit(1)
									if run.failed > 0 { Text("\(run.failed) failed").foregroundStyle(.red) }
									Spacer(minLength: 8)
									Text(elapsed(run.date, context.date)).monospacedDigit().foregroundStyle(.secondary)
								}
								.font(.callout)
							}
						}
						.padding(.horizontal, 14)
					}
					.transition(.opacity)
				}
			}
			.padding(.top, 12)
		}
	}

	private func elapsed(_ since: Date, _ now: Date) -> String {
		let seconds = max(0, Int(now.timeIntervalSince(since)))
		return seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m \(seconds % 60)s"
	}
}

// MARK: - Savings

/// What the servers sent against what the agent read, as one bar: the small blue part is what the
/// agent read, the green rest stayed out of its context.
struct SavingsBar: View {
	let sent: Double
	let read: Double

	var body: some View {
		let share = sent > 0 ? min(1, max(0, read / sent)) : 1
		GeometryReader { proxy in
			HStack(spacing: 0) {
				Rectangle().fill(Color.accentColor).frame(width: max(2, proxy.size.width * share))
				Rectangle().fill(Color.green.opacity(0.4))
			}
		}
		.frame(height: 7)
		.clipShape(Capsule())
	}
}

/// The Overview's savings, in a sentence: what Plugboard kept out of the agents' context, the share
/// of what servers sent, and the details under a bar.
struct SavingsSummary: View {
	let stats: ActivityStats

	var body: some View {
		let savings = stats.savings
		VStack(alignment: .leading, spacing: 8) {
			if let savings, savings.sentBytes > 0 {
				let share = Int((savings.keptOut / savings.sentBytes * 100).rounded())
				(Text("Plugboard kept ") + Text("\(tokens(savings.keptOut)) tokens").foregroundStyle(.green).bold() + Text(" out of your agents’ context, which is ") + Text("\(share)%").bold() + Text(" of what servers sent back."))
					.font(.title3)
					.fixedSize(horizontal: false, vertical: true)
				SavingsBar(sent: savings.sentBytes, read: savings.readChars).frame(maxWidth: 520)
			}
			let details = [
				savings.flatMap { $0.runs > 0 && $0.keptOut > 0 ? "\(tokens($0.keptOut / Double($0.runs))) tokens per run" : nil },
				stats.definitions.map { "\($0.tools.formatted()) tool definitions (\(tokens($0.chars)) tokens) never loaded" },
				savings.flatMap { $0.caught > 0 ? "\(plural($0.caught, "bad call")) caught before sending" : nil },
			].compactMap { $0 }
			if !details.isEmpty {
				Text(details.joined(separator: " · ")).font(.callout).foregroundStyle(.secondary)
			}
		}
		.help("Tokens are estimated from size, about four characters to a token. Direct calls hand the reply back whole, so most of this comes from scripts.")
	}
}
