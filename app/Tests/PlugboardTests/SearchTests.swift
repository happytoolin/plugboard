import Foundation
import Testing
@testable import Plugboard

@Suite("Searching the sidebar")
struct SearchTests {
	@Test func `finds names by letters in order, best matches first`() throws {
		#expect(Fuzzy.score("lsiss", "list_issues") != nil)
		#expect(Fuzzy.score("issues", "list_issues")! > Fuzzy.score("lsiss", "list_issues")!)
		#expect(Fuzzy.score("dd logs", "datadog__search_logs") != nil)
		#expect(Fuzzy.score("xyz", "list_issues") == nil)
		// Scattered single letters across a long name are not a match.
		#expect(Fuzzy.score("aeiou", "vercel__get_deployment_build_logs") == nil)
		// Word starts count: "gdl" is get_deployment_logs before something that merely contains the letters.
		#expect(Fuzzy.score("gdl", "get_deployment_logs")! > Fuzzy.score("gdl", "ignore_debug_flag")!)
		#expect(Fuzzy.score("GetIssue", "linear__getIssue") != nil)
	}

	@Test func `matches runs by whole words only`() {
		#expect(Fuzzy.contains("timeout linear", "linear__list_issues failed: MCP request timed out (timeout)"))
		#expect(!Fuzzy.contains("lnr", "linear__list_issues"))
	}

	@Test func `groups what it found: pages, settings, tools`() {
		let tools = [
			CatalogEntry(id: "linear__list_issues", server: "linear", name: "list_issues", title: nil, summary: "List issues in a team."),
			CatalogEntry(id: "datadog__search_logs", server: "datadog", name: "search_logs", title: nil, summary: "Search logs."),
			CatalogEntry(id: "vercel__get_project", server: "vercel", name: "get_project", title: nil, summary: "One project, with its issues count."),
		]
		let found = SearchResults.find("issues", servers: [], tools: tools, runs: [])
		#expect(found.tools.map(\.id) == ["linear__list_issues", "vercel__get_project"])
		#expect(SearchResults.find("lock", servers: [], tools: [], runs: []).pages.first == .access)
		#expect(SearchResults.find("dock", servers: [], tools: [], runs: []).settings.map(\.title) == ["Show in Dock"])
		#expect(SearchResults.find("   ", servers: [], tools: tools, runs: []).isEmpty)
	}

	@Test func `marks what matched, everywhere it is`() {
		func marked(_ query: String, _ text: String) -> [String] { Fuzzy.matches(query, in: text).map { String(text[$0]) } }
		#expect(marked("issue", "List issues, Search Issues") == ["issue", "Issue"])
		#expect(marked("search issues", "Search issues") == ["Search", "issues"])
		// Overlapping words are one mark, and a word that isn't there is none.
		#expect(marked("iss issues", "List issues") == ["issues"])
		#expect(marked("zzzz", "List issues").isEmpty)
		#expect(marked("lsiss", "List issues").joined() == "Lsiss")
	}

	@Test func `a run shows the tools that match first, and the words when no tool does`() throws {
		let run = try #require(Fixtures.decode(Execution.self, [
			"id": "x", "client": "claude-code", "ok": true, "code": "// Why?\nconst rate = await lookUp(\"the TaxRate table\");\nreturn rate;",
			"calls": ["datadog__search_logs", "sentry__search_issues", "linear__save_issue"].map { ["id": $0, "ok": true, "ms": 1] as [String: Any] },
		] as [String: Any]))
		#expect(RunMatch(run, query: "issue") == RunMatch(title: "Search issues, Save issue and 1 more", snippet: nil))
		let byScript = RunMatch(run, query: "taxrate")
		#expect(byScript.title == run.toolsHeadline)
		#expect(byScript.snippet?.contains("TaxRate table") == true)
		#expect(byScript.snippet?.hasPrefix("Script: …") == true)
		// The agent's name is on the row already.
		#expect(RunMatch(run, query: "claude").snippet == nil)
	}

	@Test func `Return opens the first result listed`() {
		guard case .page(.agents)? = SearchResults.find("agents", servers: [], tools: [], runs: []).first else { return #expect(Bool(false), "Agents comes first") }
		#expect(SearchResults().first == nil)
	}
}
