import Testing
@testable import Plugboard

@Suite("Back and Forward")
@MainActor
struct HistoryTests {
	@Test("retrace the pages and server pages visited")
	func retrace() {
		let store = Store()
		store.go(to: Place(page: .agents))
		store.go(to: Place(page: .servers))
		store.go(to: Place(page: .servers, server: "linear"))
		store.go(to: Place(page: .activity))

		store.goBack()
		#expect(store.place == Place(page: .servers, server: "linear"))
		#expect(store.selectedServer == "linear")
		store.goBack()
		#expect(store.place == Place(page: .servers))
		store.goForward()
		#expect(store.place == Place(page: .servers, server: "linear"))
		#expect(store.canGoForward)
	}

	@Test("a new place clears Forward, and the same place is not a step")
	func newPlace() {
		let store = Store()
		store.go(to: Place(page: .agents))
		store.go(to: Place(page: .discover))
		store.goBack()
		#expect(store.canGoForward)
		store.go(to: Place(page: .activity))
		#expect(!store.canGoForward)

		let steps = store.backList.count
		store.go(to: Place(page: .activity))
		#expect(store.backList.count == steps)
	}

	@Test("a link to a server records the page it came from")
	func link() {
		let store = Store()
		store.go(to: Place(page: .activity))
		store.navigate(to: .servers("datadog"))
		#expect(store.place == Place(page: .servers, server: "datadog"))
		store.goBack()
		#expect(store.place == Place(page: .activity))
	}
}
