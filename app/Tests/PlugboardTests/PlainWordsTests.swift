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
