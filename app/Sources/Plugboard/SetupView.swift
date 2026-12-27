import SwiftUI

/// The first minutes with Plugboard, in three steps: servers, an agent, a first run. Each has its
/// button until it is done, and what was done after. Which are done is read from what Plugboard has
/// (`Setup`), so it is right in any order, and the steps go away by themselves.
struct SetupSteps: View {
	@Environment(Store.self) private var store
	let setup: Setup

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			ForEach(Setup.Step.allCases) { step in
				if step != .servers { Divider().padding(.leading, 52) }
				row(step)
			}
		}
		.background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
		.animation(Motion.standard, value: setup)
	}

	private func row(_ step: Setup.Step) -> some View {
		let done = setup.done.contains(step)
		return HStack(alignment: .center, spacing: 14) {
			Image(systemName: done ? "checkmark.circle.fill" : "\(step.rawValue + 1).circle")
				.font(.title2)
				.foregroundStyle(done ? AnyShapeStyle(.green) : setup.next == step ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
				.frame(width: 24)
				.contentTransition(.symbolEffect(.replace))
				.accessibilityLabel(done ? "Done" : "Step \(step.rawValue + 1)")
			VStack(alignment: .leading, spacing: 2) {
				Text(title(step)).fontWeight(.medium).foregroundStyle(done ? .secondary : .primary)
				Text(detail(step)).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
			}
			Spacer(minLength: 12)
			if !done { HStack(spacing: 8) { buttons(step) }.fixedSize() }
		}
		.padding(.horizontal, 14)
		.padding(.vertical, 12)
		.accessibilityElement(children: .contain)
	}

	private func title(_ step: Setup.Step) -> String {
		switch step {
		case .servers: "Add your servers"
		case .agent: "Connect an agent"
		case .run: "Ask it something"
		}
	}

	private func detail(_ step: Setup.Step) -> String {
		let done = setup.done.contains(step)
		switch step {
		case .servers:
			guard done else { return "Bring over the ones your agents already use, or add one yourself." }
			return Self.names(store.servers.map(\.displayName))
		case .agent:
			if !setup.restart.isEmpty { return "Restart \(Self.names(setup.restart)) to finish: agents load Plugboard when they start." }
			let connected = store.agents.filter(\.connected).map(\.label)
			if done { return connected.isEmpty ? "An agent has used Plugboard." : Self.names(connected) }
			if let error = store.agentsError { return "\(error.title). The Agents page says how to fix it." }
			if store.agents.isEmpty { return "Looking for the agents on this Mac…" }
			let found = store.agents.filter(\.present).map(\.label)
			return found.isEmpty ? "Claude Code, Codex, Cursor, and others can use all your servers through Plugboard." : "\(Self.names(found)) can use all your servers through Plugboard."
		case .run:
			if done { return store.activity.first.map { "\(AgentIcon.name($0.client, in: store)) ran something \($0.date.formatted(.relative(presentation: .named)))." } ?? "" }
			return setup.next == .run ? "Paste this into your agent. What it runs shows here." : "What your agent runs through Plugboard shows here."
		}
	}

	@ViewBuilder private func buttons(_ step: Setup.Step) -> some View {
		switch step {
		case .servers:
			Button("Add…") { store.sheet = .addServer }.help("Add one by its URL or command")
			main(step, "Import…") { store.sheet = .importServers }
		case .agent:
			if store.agentsError != nil {
				main(step, "Try Again") { Task { await store.loadAgents() } }
			} else if store.agents.isEmpty {
				ProgressView().controlSize(.small)
			} else {
				main(step, setup.restart.isEmpty ? "Choose Agents" : "Show Agents") { store.navigate(to: .agents) }
			}
		case .run:
			// Nothing to ask yet while there is no agent to ask.
			if setup.next == .run { CopyQuestion(question: question) }
		}
	}

	/// The step to do now has the prominent button; the ones after it can still be done first.
	@ViewBuilder private func main(_ step: Setup.Step, _ title: String, _ action: @escaping () -> Void) -> some View {
		if setup.next == step { Button(title, action: action).buttonStyle(.borderedProminent) } else { Button(title, action: action) }
	}

	private var question: String { Self.question(for: store.servers) }

	/// Something any agent can do at once, with a server that works, and that only reads.
	static func question(for servers: [Server]) -> String {
		let ready = servers.first { $0.group == .ready && ($0.tools ?? 0) > 0 }
		return ready.map { "Use Plugboard to find out what you can do with \($0.displayName), then try one tool that only reads." } ?? "Use Plugboard to find out which of my servers you can use."
	}

	/// "GitHub", "GitHub and Linear", "GitHub, Linear, Sentry, and 5 more".
	static func names(_ all: [String]) -> String {
		let shown = all.count > 4 ? all.prefix(3) + ["\(all.count - 3) more"] : all[...]
		return shown.formatted(.list(type: .and).locale(Locale(identifier: "en")))
	}
}

/// Copies a first question for the agent, and says it did.
struct CopyQuestion: View {
	let question: String
	@State private var copied = false

	var body: some View {
		Button {
			copy(question)
			copied = true
			Task {
				try? await Task.sleep(for: .seconds(2))
				copied = false
			}
		} label: {
			Text(copied ? "Copied" : "Copy a Question")
		}
		.buttonStyle(.borderedProminent)
		.help("Copies: “\(question)”")
	}
}

/// Overview before anything ever ran: what Plugboard is, in a sentence, and the steps.
struct Welcome: View {
	let setup: Setup

	private var title: String {
		switch setup.done.count {
		case 0: "Welcome to Plugboard"
		case 1: "Two steps left"
		default: "One step left"
		}
	}

	var body: some View {
		VStack(spacing: 24) {
			VStack(spacing: 8) {
				Image(nsImage: Mark.plugged)
					.resizable()
					.renderingMode(.template)
					.frame(width: 44, height: 44)
					.foregroundStyle(.tint)
					.padding(.bottom, 4)
					.accessibilityHidden(true)
				Text(title).font(.title.weight(.semibold))
				Text("Connect your MCP servers once, and every agent can use them.").foregroundStyle(.secondary)
			}
			SetupSteps(setup: setup)
		}
		.frame(maxWidth: 620)
		.frame(maxWidth: .infinity)
		.padding(.top, 56)
		.padding(.bottom, 16)
	}
}
