import Foundation

/// Every place in the app as one value. Links (`plugboard://…`), the menu bar, menu commands, and
/// the restored window all go through it, so each place has exactly one address.
///
///     plugboard://overview                the Overview page
///     plugboard://servers                 the Servers page
///     plugboard://servers/linear          one server's page
///     plugboard://activity/x_1a2b3c       Activity, with that run open
///     plugboard://agents
///     plugboard://discover?q=sentry       Discover, searching
///     plugboard://approvals               the waiting requests
///     plugboard://settings                General settings, in the main window
///     plugboard://settings/agent-access   one settings page (approvals, agent-access)
enum Route: Hashable, Sendable {
	case overview
	case servers(String?)
	case activity(String?)
	case agents
	case discover(String?)
	case approvals
	case settings(String?)

	static let scheme = "plugboard"

	init?(url: URL) {
		guard url.scheme?.lowercased() == Self.scheme, let host = url.host()?.lowercased() else { return nil }
		// pathComponents are already percent-decoded; the first one is "/".
		let item = url.pathComponents.dropFirst().first.flatMap { $0.isEmpty ? nil : $0 }
		switch host {
		case "overview": self = .overview
		case "servers": self = .servers(item)
		case "activity": self = .activity(item)
		case "agents": self = .agents
		case "discover":
			let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "q" }?.value
			self = .discover(query.flatMap { $0.isEmpty ? nil : $0 })
		case "approvals": self = .approvals
		case "settings":
			guard item == nil || Page.allCases.contains(where: { $0.settingsSlug == item?.lowercased() }) else { return nil }
			self = .settings(item?.lowercased())
		default: return nil
		}
	}

	var url: URL {
		var parts = URLComponents()
		parts.scheme = Self.scheme
		switch self {
		case .overview:
			parts.host = "overview"
		case let .servers(name):
			parts.host = "servers"
			if let name { parts.path = "/\(name)" }
		case let .activity(run):
			parts.host = "activity"
			if let run { parts.path = "/\(run)" }
		case .agents:
			parts.host = "agents"
		case let .discover(query):
			parts.host = "discover"
			if let query, !query.isEmpty { parts.queryItems = [URLQueryItem(name: "q", value: query)] }
		case .approvals:
			parts.host = "approvals"
		case let .settings(slug):
			parts.host = "settings"
			if let slug { parts.path = "/\(slug)" }
		}
		// Always valid: a fixed scheme and host, and a path URLComponents encodes itself.
		return parts.url ?? URL(string: "\(Self.scheme)://servers")!
	}

	/// The sidebar page it lives on, if any (the waiting requests open a panel).
	var page: Page? {
		switch self {
		case .overview: .overview
		case .servers: .servers
		case .activity: .activity
		case .agents: .agents
		case .discover: .discover
		case let .settings(slug): Page.allCases.first { $0.isSetting && $0.settingsSlug == slug } ?? .general
		case .approvals: nil
		}
	}
}

/// The sheets a menu command or a button anywhere can open on the main window.
enum AppSheet: String, Identifiable {
	case addServer
	case importServers
	var id: Self { self }
}
