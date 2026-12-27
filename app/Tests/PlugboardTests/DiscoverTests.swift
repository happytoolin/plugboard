import Testing
@testable import Plugboard

@Suite("Discover")
struct DiscoverTests {
	@Test @MainActor func stackTitles() throws {
		let stacks = Fixtures.registrySearch.filter { $0.publisher == "getvda.ai" }
		#expect(stacks.count > 1)
		#expect(Set(stacks.map(\.displayTitle)).count == stacks.count)
		for entry in Fixtures.registryPopular where entry.official {
			#expect(entry.displayTitle == entry.title)
		}
	}

	@Test @MainActor func directoryListing() throws {
		let entry = try #require(Fixtures.registrySearch.first { $0.id == "directory/pg-aiguide" })
		#expect(entry.ownDomain == true)
		#expect(entry.listedBy == ["Claude"])
		#expect(!entry.official)
		#expect(entry.destination == "https://mcp.tigerdata.com/docs")
	}
}

@Test func manualConnectionFields() {
	#expect(validServerURL("https://example.com/mcp"))
	#expect(!validServerURL("http:"))
	#expect(!validServerURL("httpx://example.com"))
	#expect(validEnvironment("", ""))
	#expect(validEnvironment("EXAMPLE_KEY", "a=b"))
	#expect(!validEnvironment("KEY", ""))
	#expect(!validEnvironment("A=B", "value"))
}

@Test func importNames() {
	let selection: Set<String> = ["example", "other"]
	#expect(validImportNames(selection, aliases: ["example": "example-2"], taken: ["example"]))
	#expect(!validImportNames(selection, aliases: ["example": "other"], taken: []))
	#expect(!validImportNames(selection, aliases: [:], taken: ["example"]))
	#expect(!validImportNames(["--all"], aliases: [:], taken: []))
}
