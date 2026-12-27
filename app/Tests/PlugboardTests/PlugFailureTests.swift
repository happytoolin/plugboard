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

	@Test func `knows an agent by any name it gives, and claims no runs for one that runs others`() throws {
		let stats = try stats([("codex-mcp-client", 7), ("Cursor", 4), ("claude-code", 40)])
		#expect(AgentUse(of: "codex", in: stats).runs == 7)
		#expect(AgentUse(of: "cursor", in: stats).client == "Cursor")
		#expect(AgentUse(of: "t3-code", in: stats).text == nil)
	}

	@Test func `says no runs only when the totals are known`() throws {
		#expect(AgentUse(of: "codex", in: nil).text == nil)
		#expect(AgentUse(of: "codex", in: try stats([])).text == "no runs in the last 24 hours")
		#expect(AgentUse(of: "codex", in: try stats([])).client == nil)
	}
}

@Suite("Installing the plug the app carries")
struct PlugInstallerTests {
	private func folder() throws -> URL {
		let folder = FileManager.default.temporaryDirectory.appending(path: "plug-install-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
		return folder
	}

	@Test func `goes in as a new file, ready to run, without a download's mark`() throws {
		let folder = try folder()
		defer { try? FileManager.default.removeItem(at: folder) }
		let source = folder.appending(path: "carried"), target = folder.appending(path: "home/.local/bin/plug")
		try Data("#!/bin/sh\necho new\n".utf8).write(to: source)
		#expect(setxattr(source.path, "com.apple.quarantine", "0081;0;Safari;", 14, 0, 0) == 0)
		try PlugInstaller.install(source, to: target)
		#expect(FileManager.default.isExecutableFile(atPath: target.path))
		#expect(getxattr(target.path, "com.apple.quarantine", nil, 0, 0, 0) < 0)

		// Over an older one: another file in its place, never the same one with other bytes.
		func number() throws -> Int { try #require(try FileManager.default.attributesOfItem(atPath: target.path)[.systemFileNumber] as? Int) }
		let before = try number()
		try Data("#!/bin/sh\necho newer\n".utf8).write(to: source)
		try PlugInstaller.install(source, to: target)
		#expect(try number() != before)
		#expect(try String(contentsOf: target, encoding: .utf8).contains("newer"))
		#expect(try FileManager.default.contentsOfDirectory(atPath: target.deletingLastPathComponent().path) == ["plug"])
	}

	@Test func `leaves the old one alone when it can't`() throws {
		let folder = try folder()
		defer { try? FileManager.default.removeItem(at: folder) }
		let target = folder.appending(path: "plug")
		try Data("old".utf8).write(to: target)
		#expect(throws: (any Error).self) { try PlugInstaller.install(folder.appending(path: "nothing"), to: target) }
		#expect(try String(contentsOf: target, encoding: .utf8) == "old")
		#expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["plug"])
	}

	@Test func `offers an update only to a newer version`() {
		#expect(PlugInstaller.update(from: "0.9.0", app: "0.10.0") == "0.10.0")
		#expect(PlugInstaller.update(from: "0.10.0", app: "0.10.0") == nil)
		#expect(PlugInstaller.update(from: "0.10.0", app: "0.9.0") == nil)
		#expect(PlugInstaller.update(from: "fixtures", app: "0.9.0") == nil)
		// A preview comes before its finished version, and previews follow their number.
		#expect(PlugInstaller.update(from: "0.1.0-alpha.1", app: "0.1.0") == "0.1.0")
		#expect(PlugInstaller.update(from: "0.1.0", app: "0.1.0-alpha.2") == nil)
		#expect(PlugInstaller.update(from: "0.1.0-alpha.9", app: "0.1.0-alpha.10") == "0.1.0-alpha.10")
		#expect(PlugInstaller.update(from: "0.1.0-alpha.2", app: "0.1.0-beta.1") == "0.1.0-beta.1")
		#expect(PlugInstaller.update(from: "0.1.0", app: "0.2.0-alpha.1") == "0.2.0-alpha.1")
	}

	@Test func `asks for a terminal only when the app carries none`() {
		for failure in [PlugFailure.missing, .damaged, .mismatch] {
			#expect(!failure.detail(inTerminal: false).contains("Terminal"))
			#expect(failure.detail(inTerminal: true).contains("Terminal"))
		}
		#expect(PlugFailure.failed("No disk space").detail(inTerminal: false) == "No disk space")
	}
}
