import Foundation
import Testing
@testable import Plugboard

/// What the daemon, a server, or a hand-edited config can send that must not crash or stall the app.
@Suite("Weird and large input")
struct StressTests {
	@Test("durations never crash, however broken")
	func durations() {
		#expect(formatMicroseconds(840) == "840µs")
		#expect(formatMicroseconds(12_000) == "12ms")
		#expect(formatMicroseconds(1_200_000) == "1.2s")
		#expect(formatMicroseconds(123_000_000) == "2m03s")
		#expect(formatMicroseconds(3_700_000_000) == "1h01m")
		for broken in [Double.nan, .infinity, -.infinity, -1, 1e18, 1e300, -1e300] {
			#expect(formatMicroseconds(broken) == "?")
		}
	}

	@Test("numbers in attributes read as text without crashing")
	func numbers() {
		#expect(JSONValue.number(42).string == "42")
		#expect(JSONValue.number(0.5).string == "0.5")
		#expect(JSONValue.number(1e300).string == "1e+300")
		#expect(JSONValue.number(-1e20).string == "-1e+20")
		#expect(wholeNumberText(9_007_199_254_740_993) == nil)
		#expect(wholeNumberText(.nan) == nil)
	}

	@Test("long text is cut on a character boundary and says how much is left")
	func shortenedText() {
		#expect(shortened("short", to: 10) == "short")
		let long = String(repeating: "👨‍👩‍👧‍👦", count: 100)
		let cut = shortened(long, to: 10)
		#expect(cut.hasPrefix(String(repeating: "👨‍👩‍👧‍👦", count: 10)))
		#expect(cut.contains("more)"))
		#expect(shortened(String(repeating: "a", count: 3_000_000), to: 20_000).count < 20_100)
	}

	@Test("a list keeps the items it can read and leaves out the rest")
	func lossy() throws {
		let json = #"[{"id":"a","ok":true,"ms":1},{"id":7},"text",null,{"id":"b","ok":false,"ms":2},[1,2]]"#
		let calls = try JSONDecoder().decode(Lossy<Execution.Call>.self, from: Data(json.utf8)).items
		#expect(calls.map(\.id) == ["a", "b"])
		#expect(throws: DecodingError.self) { try JSONDecoder().decode(Lossy<Execution.Call>.self, from: Data(#"{"not":"a list"}"#.utf8)) }
	}

	@Test("a run with missing or broken fields still reads, with a short summary")
	func runs() throws {
		let json = #"{"id":"r1","code":"\n\n   // @options {}\n\n  const x = 1;\nmore","calls":[{"id":"t__a","ok":true,"ms":1},{"id":"t__b","ok":false,"ms":1},{"id":"t__b","ok":true,"ms":1},{"id":"t__a","ok":true,"ms":1},{"id":"t__c","ok":true,"ms":1}],"durationMs":"slow"}"#
		let run = try JSONDecoder().decode(Execution.self, from: Data(json.utf8))
		#expect(run.summary == "const x = 1;")
		#expect(run.lines == 6)
		#expect(run.failedCalls == 1)
		#expect(run.durationMs == 0)
		#expect(run.client == "unknown")
		// Most used first; a tie keeps the order of first use.
		#expect(run.callGroups.map(\.tool) == ["t__a", "t__b", "t__c"])
		#expect(run.callGroups.map(\.failed) == [0, 1, 0])

		let huge = String(repeating: "x", count: 100_000)
		#expect(Execution.summary(of: huge, kind: "execute").count == 240)
		#expect(Execution.summary(of: "", kind: "call") == "call")
	}

	@Test("a broken trace shows every span once: repeats, loops, orphans, and a deep chain")
	func brokenTrace() throws {
		var spans: [String] = [
			#"{"span_id":"root","name":"root","kind":1,"start_us":0,"end_us":10,"status_code":0}"#,
			#"{"span_id":"a","parent_span_id":"root","name":"a","kind":1,"start_us":1,"status_code":0}"#,
			#"{"span_id":"a","parent_span_id":"root","name":"a again","kind":1,"start_us":2,"status_code":0}"#,
			#"{"span_id":"self","parent_span_id":"self","name":"self","kind":1,"start_us":3,"status_code":0}"#,
			#"{"span_id":"x","parent_span_id":"y","name":"x","kind":1,"start_us":4,"status_code":0}"#,
			#"{"span_id":"y","parent_span_id":"x","name":"y","kind":1,"start_us":5,"status_code":0}"#,
			#"{"span_id":"orphan","parent_span_id":"gone","name":"orphan","kind":1,"start_us":6,"status_code":0}"#,
			#"{"span_id":5,"name":[]}"#,
		]
		for depth in 0..<50_000 {
			spans.append(#"{"span_id":"d\#(depth)","parent_span_id":"\#(depth == 0 ? "root" : "d\(depth - 1)")","name":"level","kind":1,"start_us":\#(depth),"status_code":0}"#)
		}
		let events = (0..<3).map { _ in #"{"time_us":1,"span_id":"root","event_name":"same"}"# }
		let json = #"{"traceId":"t","spans":[\#(spans.joined(separator: ","))],"events":[\#(events.joined(separator: ","))]}"#
		let trace = try JSONDecoder().decode(Trace.self, from: Data(json.utf8))
		let tree = TraceTree(trace: trace, showAll: true)

		var spanIds: [String] = []
		var rowIds: [String] = []
		var stack = tree.roots
		while let item = stack.popLast() {
			rowIds.append(item.id)
			if case let .span(node) = item {
				spanIds.append(node.span.id)
				stack.append(contentsOf: node.items)
			}
		}
		// Every distinct span appears exactly once, and every row id is unique.
		#expect(spanIds.count == Set(spanIds).count)
		#expect(Set(spanIds) == Set(["root", "a", "self", "x", "y", "orphan"] + (0..<50_000).map { "d\($0)" }))
		#expect(rowIds.count == Set(rowIds).count)
		#expect(tree.total >= 1)
	}

	@Test("the trace on screen: children unless collapsed, an opened span's detail under it, any depth")
	func traceLines() throws {
		var spans = [
			#"{"span_id":"root","name":"root","kind":1,"start_us":0,"status_code":0}"#,
			#"{"span_id":"call","parent_span_id":"root","name":"tools/call x","kind":2,"start_us":1,"status_code":2,"status_message":"boom"}"#,
			#"{"span_id":"leaf","parent_span_id":"call","name":"leaf","kind":1,"start_us":2,"status_code":0}"#,
		]
		for depth in 0..<50_000 {
			spans.append(#"{"span_id":"d\#(depth)","parent_span_id":"\#(depth == 0 ? "root" : "d\(depth - 1)")","name":"level","kind":1,"start_us":\#(3 + depth),"status_code":0}"#)
		}
		let trace = try JSONDecoder().decode(Trace.self, from: Data(#"{"traceId":"t","spans":[\#(spans.joined(separator: ","))],"events":[]}"#.utf8))
		let tree = TraceTree(trace: trace, showAll: true)

		#expect(tree.lines(collapsed: ["root"], opened: []).map(\.id) == ["root"])
		let open = tree.lines(collapsed: ["d0"], opened: ["call"])
		#expect(open.map(\.id) == ["root", "call", "detail-call", "leaf", "d0"])
		#expect(open.map(\.depth) == [0, 1, 2, 2, 1])
		// The root's spans one level down: the call and the chain.
		#expect(tree.allNodes.first { $0.span.id == "root" }?.childCount == 2)

		// Nothing collapsed: every span once, the deepest at depth 50,000, no recursion.
		let all = tree.lines(collapsed: [], opened: [])
		#expect(all.count == 3 + 50_000)
		#expect(all.last?.depth == 50_000)
		#expect(Set(all.map(\.id)).count == all.count)
	}

	@Test("names and ids stay one part of an API path")
	func pathParts() {
		#expect(DaemonClient.part("linear") == "linear")
		#expect(DaemonClient.part("a b") == "a%20b")
		#expect(DaemonClient.part("a/b") == "a%2Fb")
		#expect(DaemonClient.part("50%") == "50%25")
		#expect(DaemonClient.part("é") == "%C3%A9")
		#expect(DaemonClient.part("a+b&c") == "a%2Bb%26c")
	}

	@Test("--json goes before \"--\", so a search can start with a dash")
	func jsonFlag() {
		#expect(withJSONFlag(["connect"]) == ["connect", "--json"])
		#expect(withJSONFlag(["discover", "--", "-rf"]) == ["discover", "--json", "--", "-rf"])
	}

	@Test("no source file has text that was decoded twice (Couldnât)")
	func noGarbledText() throws {
		let sources = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../Sources/Plugboard").standardized
		let files = try FileManager.default.contentsOfDirectory(at: sources, includingPropertiesForKeys: nil).filter { $0.pathExtension == "swift" }
		#expect(!files.isEmpty)
		for file in files {
			let text = try String(contentsOf: file, encoding: .utf8)
			#expect(!text.contains("\u{00E2}\u{0080}"), "\(file.lastPathComponent) has garbled text")
		}
	}
}
