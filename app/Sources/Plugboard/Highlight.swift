import AppKit
import SwiftUI

/// Syntax colors for the code the app shows: scripts (JavaScript), and arguments, results, and
/// output (JSON). A small tokenizer, not a parser, so it never fails: half a JSON document, a script
/// cut at 20,000 characters, or a string left open all come out readable. Results are kept, since a
/// view asks again on every redraw.
enum Highlight {
	enum Language: String, Sendable {
		case javascript, json, plain
	}

	/// What a piece of text is, for its color.
	enum Kind: Sendable, Equatable {
		case plain, keyword, string, number, comment, function, property
	}

	/// JSON when it looks like JSON, else plain: for output, which can be either.
	static func guess(_ text: String) -> Language {
		let start = text.unicodeScalars.first { !CharacterSet.whitespacesAndNewlines.contains($0) }
		return start == "{" || start == "[" ? .json : .plain
	}

	/// The text with its colors. Past 100,000 characters (Show All on something huge) it stays
	/// plain: coloring would cost more than it helps.
	static func attributed(_ text: String, as language: Language) -> AttributedString {
		guard language != .plain, text.utf8.count <= 100_000 else { return AttributedString(text) }
		let key = "\(language.rawValue)\u{0}\(text)" as NSString
		if let known = cache.object(forKey: key) { return known.value }
		var result = AttributedString()
		for (piece, kind) in tokens(text, as: language) {
			var part = AttributedString(String(piece))
			if let color = color(kind) { part.foregroundColor = color }
			result.append(part)
		}
		cache.setObject(Box(result), forKey: key, cost: text.utf8.count)
		return result
	}

	/// The text split into colored pieces, in order; joined, they are the text again.
	static func tokens(_ text: String, as language: Language) -> [(Substring, Kind)] {
		guard language != .plain else { return [(text[...], .plain)] }
		var out: [(Substring, Kind)] = []
		let scalars = text.unicodeScalars
		var i = scalars.startIndex
		/// The last piece that wasn't space, for telling `.name` (a property) from `name`.
		var previous: Unicode.Scalar?

		func emit(_ end: String.Index, _ kind: Kind) {
			guard i < end else { return }
			// Neighbors of one kind merge, so the text has as few runs as it can.
			if let last = out.last, last.1 == kind, last.0.endIndex == i {
				out[out.count - 1] = (text[last.0.startIndex..<end], kind)
			} else {
				out.append((text[i..<end], kind))
			}
			i = end
		}
		func peek(_ offset: Int = 0) -> Unicode.Scalar? {
			guard let index = scalars.index(i, offsetBy: offset, limitedBy: scalars.endIndex), index < scalars.endIndex else { return nil }
			return scalars[index]
		}
		/// The next character that isn't space, after `index`.
		func next(after index: String.Index) -> Unicode.Scalar? {
			var j = index
			while j < scalars.endIndex, CharacterSet.whitespaces.contains(scalars[j]) { j = scalars.index(after: j) }
			return j < scalars.endIndex ? scalars[j] : nil
		}

		while i < scalars.endIndex {
			let c = scalars[i]
			var j = scalars.index(after: i)
			if CharacterSet.whitespacesAndNewlines.contains(c) {
				while j < scalars.endIndex, CharacterSet.whitespacesAndNewlines.contains(scalars[j]) { j = scalars.index(after: j) }
				emit(j, .plain)
				continue
			}
			defer { previous = c }
			if language == .javascript, c == "/", peek(1) == "/" {
				while j < scalars.endIndex, scalars[j] != "\n" { j = scalars.index(after: j) }
				emit(j, .comment)
			} else if language == .javascript, c == "/", peek(1) == "*" {
				j = scalars.index(after: j)
				while j < scalars.endIndex, !(scalars[j] == "*" && scalars.index(after: j) < scalars.endIndex && scalars[scalars.index(after: j)] == "/") { j = scalars.index(after: j) }
				j = min(scalars.endIndex, scalars.index(j, offsetBy: 2, limitedBy: scalars.endIndex) ?? scalars.endIndex)
				emit(j, .comment)
			} else if c == "\"" || (language == .javascript && (c == "'" || c == "`")) {
				// A string, escapes included. Quotes and apostrophes end at the line; backticks don't.
				while j < scalars.endIndex, scalars[j] != c, !(c != "`" && scalars[j] == "\n") {
					if scalars[j] == "\\" { j = scalars.index(after: j); if j == scalars.endIndex { break } }
					j = scalars.index(after: j)
				}
				if j < scalars.endIndex, scalars[j] == c { j = scalars.index(after: j) }
				// In JSON a string followed by ":" is a key.
				emit(j, language == .json && next(after: j) == ":" ? .property : .string)
			} else if isDigit(c) || (c == "-" && language == .json && peek(1).map(isDigit) == true) || (c == "." && peek(1).map(isDigit) == true && !isWord(previous)) {
				while j < scalars.endIndex {
					let d = scalars[j]
					let exponentSign = (d == "+" || d == "-") && (scalars[scalars.index(before: j)] == "e" || scalars[scalars.index(before: j)] == "E")
					guard isWord(d) || d == "." || exponentSign else { break }
					j = scalars.index(after: j)
				}
				emit(j, .number)
			} else if isWordStart(c) {
				while j < scalars.endIndex, isWord(scalars[j]) { j = scalars.index(after: j) }
				let word = String(text[i..<j])
				let kind: Kind
				if language == .json {
					kind = ["true", "false", "null"].contains(word) ? .keyword : .plain
				} else if previous != ".", keywords.contains(word) {
					kind = .keyword
				} else if next(after: j) == "(" {
					kind = .function
				} else if previous == "." {
					kind = .property
				} else {
					kind = .plain
				}
				emit(j, kind)
			} else {
				emit(j, .plain)
			}
		}
		return out
	}

	private static let keywords: Set<String> = [
		"async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "do", "else", "export",
		"extends", "false", "finally", "for", "from", "function", "if", "import", "in", "instanceof", "let", "new", "null", "of",
		"return", "static", "switch", "this", "throw", "true", "try", "typeof", "undefined", "var", "void", "while", "yield",
	]

	private static func isDigit(_ c: Unicode.Scalar) -> Bool { ("0"..."9").contains(c) }
	private static func isWordStart(_ c: Unicode.Scalar) -> Bool { c == "_" || c == "$" || CharacterSet.letters.contains(c) }
	private static func isWord(_ c: Unicode.Scalar?) -> Bool {
		guard let c else { return false }
		return isWordStart(c) || isDigit(c) || CharacterSet.decimalDigits.contains(c)
	}

	// MARK: Colors

	/// Xcode's default colors, light and dark, so code reads the way it does there.
	private static func color(_ kind: Kind) -> Color? {
		nsColor(kind).map { Color(nsColor: $0) }
	}

	/// The same colors for AppKit, which follow light and dark mode as they draw.
	static func nsColor(_ kind: Kind) -> NSColor? {
		switch kind {
		case .plain: nil
		case .keyword: Palette.keyword
		case .string: Palette.string
		case .number: Palette.number
		case .comment: Palette.comment
		case .function: Palette.function
		case .property: Palette.property
		}
	}

	private enum Palette {
		static let keyword = dynamic(light: 0x9B2393, dark: 0xFC5FA3)
		static let string = dynamic(light: 0xC41A16, dark: 0xFC6A5D)
		static let number = dynamic(light: 0x1C00CF, dark: 0xD0BF69)
		static let comment = dynamic(light: 0x5D6C79, dark: 0x7F8C98)
		static let function = dynamic(light: 0x326D74, dark: 0x67B7A4)
		static let property = dynamic(light: 0x6C36A9, dark: 0xA167E6)

		static func dynamic(light: Int, dark: Int) -> NSColor {
			func rgb(_ hex: Int) -> NSColor {
				NSColor(srgbRed: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
			}
			return NSColor(name: nil) { appearance in
				appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? rgb(dark) : rgb(light)
			}
		}
	}

	/// The colored stretches of the text as UTF-16 ranges, for a text view; plain text is left out.
	/// Pure, so it can run off the main thread; past 1 MB the text stays plain.
	static func ranges(_ text: String, as language: Language) -> [ColoredRange] {
		guard language != .plain, text.utf8.count <= 1_000_000 else { return [] }
		var out: [ColoredRange] = []
		var location = 0
		for (piece, kind) in tokens(text, as: language) {
			let length = piece.utf16.count
			if kind != .plain { out.append(ColoredRange(range: NSRange(location: location, length: length), kind: kind)) }
			location += length
		}
		return out
	}

	struct ColoredRange: Sendable, Equatable {
		let range: NSRange
		let kind: Kind
	}

	// MARK: Cache

	private final class Box: @unchecked Sendable {
		let value: AttributedString
		init(_ value: AttributedString) { self.value = value }
	}

	nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
		let cache = NSCache<NSString, Box>()
		cache.countLimit = 500
		cache.totalCostLimit = 8_000_000
		return cache
	}()
}
