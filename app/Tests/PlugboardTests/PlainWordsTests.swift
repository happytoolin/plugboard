import Testing
@testable import Plugboard

@Test func settingsMistakesAreSaidInWords() {
	#expect(settingsMistake("Invalid config /Users/you/.config/plugboard/config.jsonc:\n  - CommaExpected at line 4, column 5") == "Plugboard’s settings file has a mistake on line 4: a comma is missing.")
	#expect(settingsMistake("Invalid config /x/config.jsonc:\n  - servers.a.url must be an http or https URL") == "Plugboard’s settings file has a mistake: servers.a.url must be an http or https URL")
	#expect(settingsMistake("Plugboard didn’t answer in time.") == nil)
}

@Test func aFileThatMayNotBeReadIsNamed() {
	let denied = PlugFailure.failed("plug connect: EACCES: permission denied, open '/Users/you/.cursor/mcp.json'")
	#expect(denied.file?.lastPathComponent == "mcp.json")
	#expect(denied.detail.contains("isn’t allowed to read"))
	#expect(!denied.detail.contains("EACCES"))
	#expect(PlugFailure.failed("something else").file == nil)
}

@Test func pastedJSONNamesTheServer() {
	#expect(nameInJSON(#"{"mcpServers": {"linear": {"url": "https://mcp.linear.app/mcp"}}}"#) == "linear")
	#expect(nameInJSON(#"{"linear": {"url": "https://mcp.linear.app/mcp"}}"#) == "linear")
	#expect(nameInJSON(#"{"url": "https://mcp.linear.app/mcp"}"#) == nil)
	#expect(nameInJSON(#"{"mcpServers": {"a": {}, "b": {}}}"#) == nil)
	#expect(nameInJSON("{") == nil)
}

@Test func aTokenGoesToTheVaultWhateverItsHeader() {
	let bare = VaultedToken(server: "My.Server", header: "Authorization", token: " abc \n")
	#expect(bare.secret == "my-server-token" && bare.value == "abc" && bare.reference == "Bearer ${secret:my-server-token}")
	let basic = VaultedToken(server: "a", header: "authorization", token: "Basic xyz")
	#expect(basic.value == "xyz" && basic.reference == "Basic ${secret:a-token}")
	let odd = VaultedToken(server: "a", header: "X-Workspace", token: "Bearer of news")
	#expect(odd.value == "Bearer of news" && odd.reference == "${secret:a-token}")
}
