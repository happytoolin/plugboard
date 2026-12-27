import Foundation

/// Names made for code, said in words: `get_service_details` reads "Get service details",
/// `organizationId` reads "Organization ID". Only for showing; ids stay as they are everywhere else.
enum Readable {
	/// Short words that read as capitals.
	private static let acronyms: Set<String> = ["id", "ids", "url", "urls", "uri", "sql", "api", "http", "https", "json", "uuid", "ip", "dns", "ui", "ai", "llm", "pr", "ssh", "html", "csv", "utc", "mcp", "rum", "apm", "oauth", "jwt", "s3", "aws", "gcp", "db"]

	/// Companies and formats spelled their own way, where they are words of a tool's name: "Search Datadog logs".
	private static let brands: [String: String] = Dictionary(uniqueKeysWithValues: [
		"Airtable", "Amplitude", "Asana", "Atlassian", "Azure", "BigQuery", "ClickHouse", "ClickUp", "Cloudflare", "Confluence", "Datadog", "DynamoDB", "Figma", "GitHub", "GitLab", "Gmail", "Google", "Grafana",
		"GraphQL", "HubSpot", "Intercom", "Jira", "Kubernetes", "Laminar", "LaunchDarkly", "Mixpanel", "MongoDB", "MySQL", "Notion", "OpenAI", "PagerDuty", "PayPal", "Postgres", "PostgreSQL", "PostHog", "Prisma",
		"Redis", "Salesforce", "Sentry", "Shopify", "Slack", "Snowflake", "SQLite", "Stripe", "Supabase", "Vercel", "YouTube", "Zendesk",
	].map { ($0.lowercased(), $0) })

	/// A tool's name as words: the part after `server__`, split at underscores, dashes, dots and
	/// lowerUpper joins. A name with no such breaks (`exec`) only gets its first letter raised.
	static func tool(_ id: String) -> String {
		let name = id.range(of: "__").map { String(id[$0.upperBound...]) } ?? id
		return sentence(words(name))
	}

	/// A field's name as a label: every word that is an acronym in capitals, the first raised.
	static func field(_ key: String) -> String {
		sentence(words(key))
	}

	static func words(_ name: String) -> [String] {
		var words: [String] = []
		var current = ""
		var previous: Character?
		for character in name {
			if character == "_" || character == "-" || character == "." || character == " " {
				if !current.isEmpty { words.append(current) }
				current = ""
			} else if character.isUppercase, let previous, previous.isLowercase || previous.isNumber {
				if !current.isEmpty { words.append(current) }
				current = String(character)
			} else {
				current.append(character)
			}
			previous = character
		}
		if !current.isEmpty { words.append(current) }
		return words
	}

	private static func sentence(_ words: [String]) -> String {
		guard !words.isEmpty else { return "" }
		return words.enumerated().map { index, word in
			let lower = word.lowercased()
			if acronyms.contains(lower) { return lower == "ids" ? "IDs" : lower == "urls" ? "URLs" : lower.uppercased() }
			if let brand = brands[lower] { return brand }
			// A word already in capitals (SQL, ARN) keeps them.
			if word.count > 1, word == word.uppercased(), word.contains(where: \.isLetter) { return word }
			return index == 0 ? lower.prefix(1).uppercased() + lower.dropFirst() : lower
		}.joined(separator: " ")
	}

	/// Show the repository and change number together, even when the owner comes first.
	static func callTarget(_ arguments: String) -> String? {
		guard let fields = fields(arguments) else { return nil }
		func value(_ labels: String...) -> String? {
			fields.first { labels.contains($0.label) }?.value
		}
		guard let repo = value("Repo", "Repository") else { return nil }
		let owner = value("Owner").map { $0 + "/" } ?? ""
		let number = value("Pull number", "Issue number").map { " #" + $0 } ?? ""
		return shortened(owner + repo + number, to: 90)
	}

	/// A call's arguments as labelled fields, in their order: strings as they are, everything else as
	/// short JSON. Nil when the arguments are not a JSON object (cut short by the log, say).
	static func fields(_ arguments: String) -> [(label: String, value: String)]? {
		guard arguments.utf8.count <= 256 * 1024,
		      let data = arguments.data(using: .utf8),
		      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
		else { return nil }
		// JSONSerialization forgets the order; the text keeps it.
		let keys = object.keys.sorted { (arguments.range(of: "\"\($0)\"")?.lowerBound ?? arguments.endIndex) < (arguments.range(of: "\"\($1)\"")?.lowerBound ?? arguments.endIndex) }
		return keys.map { key in (field(key), value(object[key] as Any)) }
	}

	private static func value(_ value: Any) -> String {
		let text: String
		switch value {
		case let string as String: text = string
		case let number as NSNumber where CFGetTypeID(number) == CFBooleanGetTypeID(): text = number.boolValue ? "yes" : "no"
		case let number as NSNumber: text = number.stringValue
		case is NSNull: text = "none"
		default:
			if JSONSerialization.isValidJSONObject(value),
			   let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes]) {
				text = String(decoding: data, as: UTF8.self)
			} else {
				text = "\(value)"
			}
		}
		return text.count > 600 ? String(text.prefix(600)) + "…" : text
	}
}
