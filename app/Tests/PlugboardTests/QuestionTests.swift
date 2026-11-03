import Foundation
import Testing
@testable import Plugboard

/// Questions from upstream servers (MCP elicitation) as the daemon sends them, and form answers.
@Suite("Server questions")
struct QuestionTests {
	private let form = #"""
	{"id":"q1","server":"linear","client":"claude-code","toolId":"linear__create_issue","mode":"form","message":"Pick a team.",
	 "schema":{"type":"object","properties":{
	   "zeta":{"type":"string","title":"Name","minLength":2,"default":"Ada"},
	   "count":{"type":"integer","minimum":1,"maximum":10},
	   "ratio":{"type":"number"},
	   "agree":{"type":"boolean","default":true},
	   "team":{"type":"string","oneOf":[{"const":"eng","title":"Engineering"},{"const":"design"}]},
	   "size":{"type":"string","enum":["s","m"]},
	   "tags":{"type":"array","items":{"anyOf":[{"const":"a","title":"Alpha"},{"const":"b","title":"Beta"}]},"default":["b"]},
	   "when":{"type":"string","format":"date"},
	   "odd":{"type":["string","null"]}
	 },"required":["zeta","count","tags"]},
	 "askedIn":"claude-code","createdAt":1000,"expiresAt":61000}
	"""#

	private let link = #"""
	{"id":"q2","server":"stripe","mode":"url","message":"Sign in.","url":"https://connect.stripe.com/setup?x=1","host":"connect.stripe.com","createdAt":1,"expiresAt":2}
	"""#

	@Test func `a form question reads its fields in the server's order`() throws {
		let question = try decodeJSON(Question.self, from: Data(form.utf8))
		#expect(question.mode == .form)
		#expect(question.client == "claude-code")
		#expect(question.toolName == "create_issue")
		#expect(question.askedIn == "claude-code")
		#expect(question.expires == Date(timeIntervalSince1970: 61))
		#expect(question.fields.map(\.name) == ["zeta", "count", "ratio", "agree", "team", "size", "tags", "when", "odd"])
		let fields = Dictionary(uniqueKeysWithValues: question.fields.map { ($0.name, $0) })
		#expect(fields["zeta"]?.title == "Name")
		#expect(fields["zeta"]?.kind == .text(format: nil))
		#expect(fields["zeta"]?.required == true)
		#expect(fields["count"]?.kind == .number(integer: true))
		#expect(fields["count"]?.maximum == 10)
		#expect(fields["ratio"]?.kind == .number(integer: false))
		#expect(fields["agree"]?.kind == .toggle)
		#expect(fields["team"]?.kind == .choice([.init(value: "eng", title: "Engineering"), .init(value: "design", title: "design")]))
		#expect(fields["size"]?.kind == .choice([.init(value: "s", title: "s"), .init(value: "m", title: "m")]))
		#expect(fields["tags"]?.kind == .choices([.init(value: "a", title: "Alpha"), .init(value: "b", title: "Beta")]))
		#expect(fields["when"]?.kind == .text(format: "date"))
		// A type the app doesn't know is a text field.
		#expect(fields["odd"]?.kind == .text(format: nil))
		#expect(question.link == nil)
	}

	@Test func `without the response's bytes, fields still come in a fixed order`() throws {
		let question = try JSONDecoder().decode(Question.self, from: Data(form.utf8))
		#expect(question.fields.map(\.name) == question.fields.map(\.name).sorted())
	}

	@Test func `a link question keeps the page and its host, and opens only web pages`() throws {
		let question = try decodeJSON(Question.self, from: Data(link.utf8))
		#expect(question.mode == .url)
		#expect(question.host == "connect.stripe.com")
		#expect(question.link == URL(string: "https://connect.stripe.com/setup?x=1"))
		#expect(question.fields.isEmpty)
		#expect(question.askedIn == nil)
		let file = try decodeJSON(Question.self, from: Data(#"{"id":"q3","server":"s","mode":"url","message":"","url":"file:///etc/passwd","createdAt":1,"expiresAt":2}"#.utf8))
		#expect(file.link == nil)
		#expect(file.url == "file:///etc/passwd")
	}

	@Test func `the list keeps the questions it can read, and an older daemon sends none`() throws {
		let json = #"{"version":4,"pending":[],"questions":[\#(form),{"id":"bad","server":"s","mode":"telepathy","message":"?","createdAt":1,"expiresAt":2},{"id":"no-url","server":"s","mode":"url","createdAt":1,"expiresAt":2},\#(link)]}"#
		let list = try decodeJSON(ApprovalList.self, from: Data(json.utf8))
		#expect(list.questions.map(\.id) == ["q1", "q2"])
		// The order holds inside the list too, where the path to the schema goes through an index.
		#expect(list.questions.first?.fields.first?.name == "zeta")
		#expect(list.questions.first?.fields.map(\.name).last == "odd")
		let old = try decodeJSON(ApprovalList.self, from: Data(#"{"version":1,"pending":[]}"#.utf8))
		#expect(old.questions.isEmpty)
	}

	@Test func `an approval says where else it was asked`() throws {
		let json = #"{"version":2,"pending":[{"id":"a1","toolId":"x__y","server":"x","tool":"y","client":"codex","why":"w","reason":"r","args":"{}","destructive":false,"askedIn":"codex","createdAt":1,"expiresAt":2},{"id":"a2","toolId":"x__y","server":"x","tool":"y","client":"codex","why":"w","reason":"r","args":"{}","destructive":false,"createdAt":1,"expiresAt":2}]}"#
		let list = try decodeJSON(ApprovalList.self, from: Data(json.utf8))
		#expect(list.pending.map(\.askedIn) == ["codex", nil])
	}

	@Test func `a form's answers become typed values, and only when they are complete`() throws {
		let fields = try decodeJSON(Question.self, from: Data(form.utf8)).fields
		var input = FormInput(fields)
		// Defaults are filled in, but a required number without one is missing.
		#expect(input.text["zeta"] == "Ada")
		#expect(input.flags["agree"] == true)
		#expect(input.picks["tags"] == ["b"])
		#expect(input.content(fields) == nil)

		input.text["count"] = "4.5"
		#expect(input.problem(fields.first { $0.name == "count" }!) == "Enter a whole number")
		input.text["count"] = "11"
		#expect(input.problem(fields.first { $0.name == "count" }!) == "At most 10")
		input.text["count"] = " 4 "
		input.text["ratio"] = "0.25"
		input.text["team"] = "eng"
		input.picks["tags"] = ["b", "a"]
		input.text["when"] = "tomorrow"
		#expect(input.content(fields) == nil)
		input.text["when"] = "2026-11-03"

		let content = try #require(input.content(fields))
		#expect(content == [
			"zeta": .string("Ada"),
			"count": .integer(4),
			"ratio": .number(0.25),
			"agree": .bool(true),
			"team": .string("eng"),
			// In the options' order, whatever order they were picked in.
			"tags": .strings(["a", "b"]),
			"when": .string("2026-11-03"),
		])
		// Empty optional fields are left out, and the JSON has the right types.
		let body = try JSONEncoder().encode(QuestionAnswer(action: "accept", content: content))
		let object = try #require(try JSONSerialization.jsonObject(with: body) as? [String: Any])
		let sent = try #require(object["content"] as? [String: Any])
		#expect(object["action"] as? String == "accept")
		#expect(sent["count"] as? Int == 4)
		#expect(sent["agree"] as? Bool == true)
		#expect(sent["tags"] as? [String] == ["a", "b"])
		#expect(sent["size"] == nil)

		// A required field emptied again holds the answer back.
		input.text["zeta"] = "   "
		#expect(input.content(fields) == nil)
		input.text["zeta"] = "A"
		#expect(input.problem(fields.first { $0.name == "zeta" }!) == "At least 2 characters")
		input.text["zeta"] = "Ada"
		input.picks["tags"] = []
		#expect(input.problem(fields.first { $0.name == "tags" }!) == "Choose at least one")
	}

	@Test func `a decline sends no content`() throws {
		let body = try JSONEncoder().encode(QuestionAnswer(action: "decline", content: nil))
		#expect(String(decoding: body, as: UTF8.self) == #"{"action":"decline"}"#)
	}

	@Test func `key order is read from awkward JSON`() {
		let json = #"{"a":{"s\"k":[1,{"x":"}"}],"b":{"properties":{"zA":1,"m":"]","a":{"n":[]}}}},"c":[0,{"properties":{"q":1,"p":2}}]}"#
		#expect(JSONOrder.keys(in: Data(json.utf8), at: [.key("a"), .key("b"), .key("properties")]) == ["zA", "m", "a"])
		#expect(JSONOrder.keys(in: Data(json.utf8), at: [.key("c"), .index(1), .key("properties")]) == ["q", "p"])
		#expect(JSONOrder.keys(in: Data(json.utf8), at: [.key("missing")]) == nil)
		#expect(JSONOrder.keys(in: Data("{\"a\":".utf8), at: [.key("a")]) == nil)
	}
}
