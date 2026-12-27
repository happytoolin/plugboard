import Foundation
import Testing
@testable import Plugboard

@Suite("Setting up")
struct SetupTests {
	@Test func `starts with servers`() {
		let setup = Setup(servers: [], agents: [], runs: [])
		#expect(setup.done.isEmpty && setup.next == .servers && !setup.complete)
	}

	@Test func `knows each step in any order`() throws {
		let server = try ServerStateTests.server("connected")
		let connected = try ServerStateTests.agent("codex", connected: true)
		let run = try ActivityTests.run("a", 1)
		#expect(try Setup(servers: [server], agents: [ServerStateTests.agent("codex", connected: false)], runs: []).next == .agent)
		#expect(Setup(servers: [], agents: [connected], runs: []).next == .servers)
		#expect(Setup(servers: [server], agents: [connected], runs: []).next == .run)
		#expect(Setup(servers: [server], agents: [connected], runs: [run]).complete)
	}

	@Test func `an agent's run proves an agent is connected, the terminal's doesn't`() throws {
		let server = try ServerStateTests.server("connected")
		#expect(try Setup(servers: [server], agents: [], runs: [ActivityTests.run("a", 1, "zed")]).complete)
		let cli = try Setup(servers: [server], agents: [], runs: [ActivityTests.run("a", 1, "cli")])
		#expect(cli.next == .agent && cli.done == [.servers, .run])
	}

	@Test func `an agent open since before has to restart first`() throws {
		let setup = try Setup(servers: [ServerStateTests.server("connected")], agents: [ServerStateTests.agent("devin", connected: true, restart: true)], runs: [])
		#expect(setup.next == .agent && setup.restart == ["Devin"])
	}

	@Test @MainActor func `names a few and counts the rest`() {
		#expect(SetupSteps.names(["GitHub"]) == "GitHub")
		#expect(SetupSteps.names(["GitHub", "Linear"]) == "GitHub and Linear")
		#expect(SetupSteps.names(["A", "B", "C", "D"]) == "A, B, C, and D")
		#expect(SetupSteps.names(["A", "B", "C", "D", "E"]) == "A, B, C, and 2 more")
	}
}
