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
}
