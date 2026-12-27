import Foundation

/// Fuzzy matching for the sidebar's search: the letters of each word typed must appear in order, and
/// matches that start words, run together, or sit early score higher, so "lsiss" finds list_issues
/// and "dd logs" finds datadog's search_logs.
enum Fuzzy {
	/// A score for one query word in a text, or nil when it doesn't match. Higher is better.
	static func word(_ query: [Character], in text: [Character], original: [Character]) -> Int? {
		guard !query.isEmpty else { return 0 }
		// A plain substring beats any scattered match, earlier ones more.
		if let at = firstIndex(of: query, in: text) {
			return 1_000 + (wordStart(at, original) ? 200 : 0) - min(at, 200) - min(text.count / 4, 100)
		}
		var score = 0
		var index = 0
		var last = -2
		var first = -1
		for char in query {
			var found = false
			while index < text.count {
				defer { index += 1 }
				guard text[index] == char else { continue }
				score += 1 + (index == last + 1 ? 6 : 0) + (wordStart(index, original) ? 9 : 0)
				if first < 0 { first = index }
				last = index
				found = true
				break
			}
			if !found { return nil }
		}
		// Long gaps make a match less likely what was meant; too scattered isn't a match at all.
		let gaps = last - first + 1 - query.count
		guard score >= query.count * 3 || query.count <= 2 else { return nil }
		return score * 10 - gaps - min(first, 50)
	}

	/// The score of a query in a text: every word of the query must match.
	static func score(_ query: String, _ text: String) -> Int? {
		let original = Array(text)
		let lowered = Array(text.lowercased())
		var total = 0
		for part in query.lowercased().split(whereSeparator: \.isWhitespace) {
			guard let score = word(Array(part), in: lowered, original: original) else { return nil }
			total += score
		}
		return total
	}

	/// The best score over several texts of one item (its name, its id, its summary).
	static func best(_ query: String, _ texts: [String?]) -> Int? {
		texts.compactMap { $0.flatMap { score(query, $0) } }.max()
	}

	/// Where a query's words are in a text, to mark them: everywhere it is as typed, else its letters in order.
	/// Empty for a word that isn't there; ranges never overlap.
	static func matches(_ query: String, in text: String) -> [Range<String.Index>] {
		var marked: [Range<String.Index>] = []
		for word in query.split(whereSeparator: \.isWhitespace) {
			var whole: [Range<String.Index>] = []
			while let range = text.range(of: word, options: .caseInsensitive, range: (whole.last?.upperBound ?? text.startIndex)..<text.endIndex) { whole.append(range) }
			if !whole.isEmpty {
				marked += whole
			} else if Fuzzy.score(String(word), text) != nil {
				var from = text.startIndex
				var letters: [Range<String.Index>] = []
				for letter in word {
					guard let range = text.range(of: String(letter), options: .caseInsensitive, range: from..<text.endIndex) else { break }
					letters.append(range)
					from = range.upperBound
				}
				if letters.count == word.count { marked += letters }
			}
		}
		var out: [Range<String.Index>] = []
		for range in marked.sorted(by: { $0.lowerBound < $1.lowerBound }) {
			if let last = out.last, range.lowerBound <= last.upperBound {
				out[out.count - 1] = last.lowerBound..<max(last.upperBound, range.upperBound)
			} else {
				out.append(range)
			}
		}
		return out
	}

	/// Whether every word of the query appears in the text as it is (no fuzziness): for runs, whose
	/// code and errors are long enough that scattered letters would match everything.
	static func contains(_ query: String, _ text: String) -> Bool {
		query.split(whereSeparator: \.isWhitespace).allSatisfy { text.localizedCaseInsensitiveContains($0) }
	}

	private static func firstIndex(of needle: [Character], in haystack: [Character]) -> Int? {
		guard needle.count <= haystack.count else { return nil }
		outer: for start in 0...(haystack.count - needle.count) {
			for offset in 0..<needle.count where haystack[start + offset] != needle[offset] { continue outer }
			return start
		}
		return nil
	}

	/// The start of a word: the first character, one after a separator, or a capital after a small letter.
	private static func wordStart(_ index: Int, _ text: [Character]) -> Bool {
		guard index > 0, index < text.count else { return index == 0 }
		let before = text[index - 1]
		if !before.isLetter && !before.isNumber { return true }
		return text[index].isUppercase && before.isLowercase
	}
}

/// One tool from the daemon's catalog (`/api/catalog`), for search.
struct CatalogEntry: Decodable, Identifiable, Sendable, Equatable {
	let id: String
	let server: String
	let name: String
	let title: String?
	let summary: String
}

/// A setting the search finds by name, on the page that has it.
struct SettingEntry: Identifiable, Sendable {
	let title: String
	let page: Page
	var id: String { "\(page.rawValue)/\(title)" }

	static let all: [SettingEntry] = [
		SettingEntry(title: "Show in Dock", page: .general),
		SettingEntry(title: "Show in menu bar", page: .general),
		SettingEntry(title: "Open at login", page: .general),
		SettingEntry(title: "Restart the background service", page: .general),
		SettingEntry(title: "Address and port", page: .general),
		SettingEntry(title: "Settings file", page: .general),
		SettingEntry(title: "Logs", page: .general),
		SettingEntry(title: "Tools without a rule", page: .approvals),
		SettingEntry(title: "Ask before risky tools", page: .approvals),
		SettingEntry(title: "Ask every time", page: .approvals),
		SettingEntry(title: "Changes by agents", page: .access),
		SettingEntry(title: "Lock settings", page: .access),
		SettingEntry(title: "Ask before every change", page: .access),
	]
}

/// One thing the search found, to open.
enum SearchHit: Sendable {
	case page(Page)
	case setting(SettingEntry)
	case server(Server)
	case tool(CatalogEntry)
	case run(Execution)
}

/// How a run found by search reads: the tools that match first, since a run of ten tools is cut short
/// long before the one looked for, and the piece of its script or error when that is what matched.
struct RunMatch: Equatable {
	let title: String
	let snippet: String?

	init(title: String, snippet: String?) {
		self.title = title
		self.snippet = snippet
	}

	init(_ run: Execution, query: String) {
		let words = query.split(whereSeparator: \.isWhitespace).map(String.init)
		func has(_ word: String, _ text: String) -> Bool { text.localizedCaseInsensitiveContains(word) }
		let tools = run.callGroups.map(\.tool)
		let matching = tools.filter { tool in words.contains { has($0, tool) || has($0, Readable.tool(tool)) } }
		if matching.isEmpty {
			title = run.toolsHeadline
		} else {
			var names: [String] = []
			for name in matching.map(Readable.tool) where !names.contains(name) { names.append(name) }
			let rest = tools.count - matching.count
			title = names.joined(separator: ", ") + (rest > 0 ? " and \(rest) more" : "")
		}
		// A word that isn't in the tools or the agent's name came from the error or the script.
		let elsewhere = words.first { word in !tools.contains { has(word, $0) || has(word, Readable.tool($0)) } && !has(word, run.client) }
		snippet = elsewhere.flatMap { word in
			Self.piece(of: run.error ?? "", around: word).map { "Error: \($0)" } ?? Self.piece(of: run.code, around: word).map { "Script: \($0)" }
		}
	}

	/// The line that has the word, starting a little before it, so it shows in a narrow row.
	static func piece(of text: String, around word: String) -> String? {
		guard let found = text.range(of: word, options: .caseInsensitive) else { return nil }
		let line = text.lineRange(for: found)
		var from = text.index(found.lowerBound, offsetBy: -14, limitedBy: line.lowerBound) ?? line.lowerBound
		// Not from the middle of a word, when there's a space to start after.
		if from > line.lowerBound, let space = text[from..<found.lowerBound].firstIndex(of: " ") { from = text.index(after: space) }
		let piece = text[from..<line.upperBound].prefix(160).trimmingCharacters(in: .whitespacesAndNewlines)
		// The quotes, commas, and brackets a line of code ends in say nothing here.
		let ending = CharacterSet(charactersIn: "\"'`,;(){}[]").union(.whitespaces)
		let clean = piece.trimmingCharacters(in: ending)
		return (from > line.lowerBound ? "…" : "") + (clean.localizedCaseInsensitiveContains(word) ? clean : piece)
	}
}

/// What the sidebar's search found, best first in each group.
struct SearchResults: Sendable {
	var pages: [Page] = []
	var settings: [SettingEntry] = []
	var servers: [Server] = []
	var tools: [CatalogEntry] = []
	var runs: [Execution] = []
	/// How many tools and runs matched in all, past the ones shown.
	var toolCount = 0
	var runCount = 0

	var isEmpty: Bool { pages.isEmpty && settings.isEmpty && servers.isEmpty && tools.isEmpty && runs.isEmpty }

	/// The first result as listed: what Return opens.
	var first: SearchHit? {
		pages.first.map(SearchHit.page) ?? settings.first.map(SearchHit.setting) ?? servers.first.map(SearchHit.server) ?? tools.first.map(SearchHit.tool) ?? runs.first.map(SearchHit.run)
	}

	static let shownPerGroup = 8

	/// Fuzzy for names (pages, settings, servers, tools); plain words for runs.
	static func find(_ query: String, servers: [Server], tools: [CatalogEntry], runs: [Execution]) -> SearchResults {
		let query = query.trimmingCharacters(in: .whitespaces)
		guard !query.isEmpty else { return SearchResults() }
		func ranked<T>(_ items: [T], _ score: (T) -> Int?) -> [T] {
			items.compactMap { item in score(item).map { (item, $0) } }.sorted { $0.1 > $1.1 }.map(\.0)
		}
		var results = SearchResults()
		results.pages = ranked(Page.allCases) { Fuzzy.best(query, [$0.rawValue] + $0.keywords) }
		results.settings = ranked(SettingEntry.all) { Fuzzy.score(query, $0.title) }
		results.servers = ranked(servers) { Fuzzy.best(query, [$0.name, $0.displayName, $0.note]) }
		let tools = ranked(tools) { tool in
			// Any match on its name comes before a tool that only mentions the words in its summary.
			if let name = Fuzzy.best(query, [tool.name, tool.id, tool.title]) { return 10_000 + name }
			return Fuzzy.contains(query, tool.summary) ? 0 : nil
		}
		results.toolCount = tools.count
		results.tools = Array(tools.prefix(shownPerGroup))
		let runs = runs.filter { run in
			Fuzzy.contains(query, [run.client, run.code, run.error ?? "", run.summary, run.calls.map(\.id).joined(separator: " ")].joined(separator: "\n"))
		}
		results.runCount = runs.count
		results.runs = Array(runs.prefix(shownPerGroup))
		return results
	}
}

extension Execution {
	/// What a run did, in words: the tools it called, or its first line when it called none.
	static func headline(_ groups: [CallGroup], summary: String) -> String {
		let tools = groups.map { group in
			let name = Readable.tool(group.tool)
			return group.count > 1 ? "\(name) ×\(group.count)" : name
		}
		return tools.isEmpty ? summary : tools.joined(separator: ", ")
	}
}
