import Foundation
import Testing
@testable import Plugboard

@Suite("Links into the app")
struct RouteTests {
	@Test("Each place has one link, and the link leads back to it", arguments: [
		Route.overview, .servers(nil), .servers("linear"), .servers("linear-2"), .servers("my.server_1"),
		.activity(nil), .activity("x_1a2b3c4d5e6f"),
		.agents, .discover(nil), .discover("sentry"), .discover("two words"),
		.approvals, .settings(nil), .settings("approvals"), .settings("agent-access"),
	])
	func roundTrip(route: Route) {
		#expect(Route(url: route.url) == route)
	}

	@Test func `reads the links the daemon and the sign-in pages send`() throws {
		#expect(Route(url: try #require(URL(string: "plugboard://servers/vercel"))) == .servers("vercel"))
		#expect(Route(url: try #require(URL(string: "plugboard://servers"))) == .servers(nil))
		#expect(Route(url: try #require(URL(string: "plugboard://approvals"))) == .approvals)
		#expect(Route(url: try #require(URL(string: "plugboard://overview"))) == .overview)
		#expect(Route(url: try #require(URL(string: "plugboard://discover?q=postgres"))) == .discover("postgres"))
		#expect(Route(url: try #require(URL(string: "PLUGBOARD://Servers/linear"))) == .servers("linear"))
	}

	@Test func `ignores links that aren't Plugboard's`() throws {
		#expect(Route(url: try #require(URL(string: "https://servers/linear"))) == nil)
		#expect(Route(url: try #require(URL(string: "plugboard://nowhere"))) == nil)
		#expect(Route(url: try #require(URL(string: "plugboard:servers"))) == nil)
	}

	@Test func `knows the sidebar page of each place`() {
		#expect(Route.servers("linear").page == .servers)
		#expect(Route.discover("x").page == .discover)
		#expect(Route.settings(nil).page == .general)
		#expect(Route.settings("agent-access").page == .access)
		#expect(Route(url: URL(string: "plugboard://settings/nowhere")!) == nil)
		#expect(Route.approvals.page == nil)
		for page in Page.allCases { #expect(page.route.page == page) }
	}
}

@Suite("Errors in plain words")
struct ProblemTests {
	@Test func `says what the network error means for Plugboard`() {
		#expect(describe(URLError(.timedOut)) == "Plugboard didn’t answer in time.")
		#expect(describe(URLError(.cannotConnectToHost)) == "Plugboard isn’t running.")
	}

	@Test func `passes the daemon's own message through`() {
		#expect(describe(DaemonError(message: "That request is no longer waiting.")) == "That request is no longer waiting.")
	}

	@Test func `reads the daemon's error answer`() {
		let error = DaemonError(status: 404, body: Data(#"{"error":"No server named \"x\".","code":"not_found"}"#.utf8))
		#expect(error.message == #"No server named "x"."#)
		#expect(error.code == "not_found")
		#expect(error.status == 404)
		#expect(describe(error) == #"No server named "x"."#)
		let bare = DaemonError(status: 502, body: Data("<html>".utf8))
		#expect(bare.message == "Plugboard answered HTTP 502.")
		#expect(bare.code == nil)
	}

	@Test func `explains a version mismatch instead of a decoding error`() {
		struct Expected: Decodable { let name: String }
		let error = #expect(throws: DecodingError.self) { try JSONDecoder().decode(Expected.self, from: Data("{}".utf8)) }
		#expect(describe(error ?? DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: ""))).contains("Update the app and the plug command together"))
	}

	@Test func `drops the CLI's failure mark from its message`() {
		#expect(PlugResult(status: 1, stdout: "", stderr: "✗ No server named \"x\"\n").message == "No server named \"x\"")
		#expect(PlugResult(status: 1, stdout: "plain out", stderr: "").message == "plain out")
	}
}
