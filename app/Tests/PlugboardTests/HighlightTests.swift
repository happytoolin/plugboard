import Foundation
import Testing
@testable import Plugboard

@Suite("Syntax colors")
struct HighlightTests {
	/// The kind given to each named piece of the text.
	private func kinds(_ text: String, _ language: Highlight.Language) -> [String: Highlight.Kind] {
		Dictionary(Highlight.tokens(text, as: language).map { (String($0.0).trimmingCharacters(in: .whitespaces), $0.1) }, uniquingKeysWith: { first, _ in first })
	}

	@Test("a script: keywords, calls, properties, strings, numbers, comments")
	func script() {
		let code = """
		const issues = await tools.linear__list_issues({ team: "ENG", limit: 25 }); // the open ones
		/* all of them */ return issues.filter((i) => i.done === false).length;
		"""
		let kinds = kinds(code, .javascript)
		#expect(kinds["const"] == .keyword)
		#expect(kinds["await"] == .keyword)
		#expect(kinds["return"] == .keyword)
		#expect(kinds["false"] == .keyword)
		#expect(kinds["linear__list_issues"] == .function)
		#expect(kinds["filter"] == .function)
		#expect(kinds["length"] == .property)
		#expect(kinds["\"ENG\""] == .string)
		#expect(kinds["25"] == .number)
		#expect(kinds["// the open ones"] == .comment)
		#expect(kinds["/* all of them */"] == .comment)
		// Plain neighbors merge: the variable name is in the plain piece after "const".
		#expect(Highlight.tokens(code, as: .javascript)[1] == (" issues = ", .plain))
	}

	@Test("JSON: keys, strings, numbers, and the literals")
	func json() {
		let kinds = kinds(#"{"name": "linear", "count": -1.5e3, "ok": true, "gone": null, "list": [1, "two"]}"#, .json)
		#expect(kinds["\"name\""] == .property)
		#expect(kinds["\"linear\""] == .string)
		#expect(kinds["-1.5e3"] == .number)
		#expect(kinds["true"] == .keyword)
		#expect(kinds["null"] == .keyword)
		#expect(kinds["\"two\""] == .string)
	}

	@Test("the pieces always join back into the text, however broken it is")
	func neverLoses() {
		let broken = [
			#"{"open": "string never ends"#, "/* comment never ends", "`template ${x} never ends", "'a\\", "\"\\", "{\"a\":", "",
			"🏳️‍🌈 \"emoji 👨‍👩‍👧‍👦\" Z̷̛̫a̴l̸g̵o̷ 1e", "مرحبا = \"بالعالم\"", ".5 + 0x1F - 1_000", "a.b.c(d)(e)", String(repeating: "\"\\\"", count: 1000),
		]
		for text in broken {
			for language in [Highlight.Language.javascript, .json] {
				#expect(Highlight.tokens(text, as: language).map { String($0.0) }.joined() == text)
				#expect(String(Highlight.attributed(text, as: language).characters) == text)
			}
		}
	}

	@Test("a direct call gets its arguments indented; a script is left alone")
	func callFormatting() {
		#expect(PrettyJSON.call(#"linear__list_issues({"team":"ENG","limit":2})"#) == "linear__list_issues({\n  \"limit\" : 2,\n  \"team\" : \"ENG\"\n})")
		let script = "const x = await tools.a({ b: 1 });\nreturn x;"
		#expect(PrettyJSON.call(script) == script)
		#expect(PrettyJSON.call("broken({not json})") == "broken({not json})")
		#expect(PrettyJSON.call("") == "")
	}

	@Test("a tool result shows the text inside its content, with real line breaks")
	func readableResults() {
		#expect(PrettyJSON.readable(#"[{"type":"text","text":"line one\nline two"}]"#) == "line one\nline two")
		#expect(PrettyJSON.readable(#"{"content":[{"type":"text","text":"{\"a\":1}"},{"type":"text","text":"b"}]}"#) == "{\n  \"a\" : 1\n}\n\nb")
		// An image item has no text: the whole result is shown, indented.
		#expect(PrettyJSON.readable(#"[{"type":"image","data":"x"}]"#).contains("\"type\" : \"image\""))
		// Cut short (previews are capped), it is not JSON: its text all the same, marked as cut.
		#expect(PrettyJSON.readable(#"[{"type":"text","text":"cut sh"#) == "cut sh…")
		#expect(PrettyJSON.readable("not json") == "not json")
	}

	@Test("output that looks like JSON is read as JSON")
	func guess() {
		#expect(Highlight.guess("  \n{\"a\": 1}") == .json)
		#expect(Highlight.guess("[1, 2]") == .json)
		#expect(Highlight.guess("Done: 3 issues") == .plain)
		#expect(Highlight.guess("") == .plain)
	}

	@Test("a 20,000-character script colors quickly, and huge text is left plain")
	func size() {
		let script = (0..<400).map { "const x\($0) = await tools.server__tool_\($0)({ \"key\": \($0), name: 'v' }); // \($0)" }.joined(separator: "\n")
		let clock = ContinuousClock()
		let elapsed = clock.measure { _ = Highlight.attributed(String(script.prefix(20_000)), as: .javascript) }
		#expect(elapsed < .seconds(1))
		let huge = String(repeating: "const a = 1;\n", count: 20_000)
		#expect(Highlight.attributed(huge, as: .javascript).runs.count == 1)
	}
}
