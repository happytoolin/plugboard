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
