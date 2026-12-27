import Foundation
import Testing
@testable import Plugboard

@Suite("When the plug command fails")
struct PlugFailureTests {
	private func failure(_ result: PlugResult) -> PlugFailure {
		PlugFailure(DaemonError(message: result.message, code: result.code))
	}

	@Test func `each cause gets its own way out`() {
		#expect(failure(.missing) == .missing)
		#expect(failure(.killed(status: 9, downloaded: true)) == .blocked)
		#expect(failure(.killed(status: 9, downloaded: false)) == .damaged)
		#expect(failure(PlugResult(status: 1, stdout: "", stderr: "✗ No disk space\n")) == .failed("No disk space"))
		#expect(PlugFailure(DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: ""))) == .mismatch)
	}

	@Test func `a command to run only where running it helps`() {
		#expect(PlugFailure.missing.command != nil)
		#expect(PlugFailure.damaged.command != nil)
		#expect(PlugFailure.blocked.command == nil)
		#expect(PlugFailure.failed("x").command == nil)
		for failure in [PlugFailure.missing, .blocked, .damaged] { #expect(failure.stopsPlug) }
		#expect(!PlugFailure.failed("x").stopsPlug)
	}

	@Test func `never fails without a word`() {
		// macOS ends a blocked plug before it can write anything: the message was empty.
		#expect(!PlugResult.killed(status: 9, downloaded: true).message.isEmpty)
		#expect(!PlugResult.killed(status: 9, downloaded: false).message.isEmpty)
		#expect(!PlugFailure.failed("").detail.isEmpty)
	}
}

@Suite("How much an agent used Plugboard")
struct AgentUseTests {
	private func stats(_ agents: [(String, Int)]) throws -> ActivityStats {
		try #require(Fixtures.decode(ActivityStats.self, [
			"since": 0, "runs": 1, "failedRuns": 0, "calls": 1, "failedCalls": 0, "hourly": [1],
			"agents": agents.map { ["client": $0.0, "runs": $0.1] as [String: Any] },
		] as [String: Any]))
	}

	@Test func `adds up the names one app connects under`() throws {
		let stats = try stats([("claude-ai", 3), ("local-agent-mode-plugboard", 5), ("claude-code", 40)])
		let desktop = AgentUse(of: "claude-desktop", in: stats)
		#expect(desktop.runs == 8)
		#expect(desktop.client == "local-agent-mode-plugboard")
		#expect(AgentUse(of: "claude-code", in: stats).text == "40 runs in the last 24 hours")
	}

	@Test func `says no runs only when the totals are known`() throws {
		#expect(AgentUse(of: "codex", in: nil).text == nil)
		#expect(AgentUse(of: "codex", in: try stats([])).text == "no runs in the last 24 hours")
		#expect(AgentUse(of: "codex", in: try stats([])).client == nil)
	}
}
