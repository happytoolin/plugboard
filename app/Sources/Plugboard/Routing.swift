import Foundation

/// Every place in the app as one value. Links (`plugboard://…`), the menu bar, menu commands, and
/// the restored window all go through it, so each place has exactly one address.
///
///     plugboard://servers                 the Servers page
///     plugboard://servers/linear          one server's page
///     plugboard://activity/x_1a2b3c       Activity, with that run open
///     plugboard://agents
///     plugboard://discover?q=sentry       Discover, searching
///     plugboard://approvals               the waiting requests
///     plugboard://settings
enum Route: Hashable, Sendable {
	case servers(String?)
	case activity(String?)
	case agents
	case discover(String?)
	case approvals
	case settings

	static let scheme = "plugboard"

	init?(url: URL) {
		guard url.scheme?.lowercased() == Self.scheme, let host = url.host()?.lowercased() else { return nil }
		// pathComponents are already percent-decoded; the first one is "/".
		let item = url.pathComponents.dropFirst().first.flatMap { $0.isEmpty ? nil : $0 }
		switch host {
		case "servers": self = .servers(item)
		case "activity": self = .activity(item)
		case "agents": self = .agents
		case "discover":
			let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "q" }?.value
			self = .discover(query.flatMap { $0.isEmpty ? nil : $0 })
		case "approvals": self = .approvals
		case "settings": self = .settings
		default: return nil
		}
	}

	var url: URL {
		var parts = URLComponents()
		parts.scheme = Self.scheme
		switch self {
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
		case .settings:
			parts.host = "settings"
		}
		// Always valid: a fixed scheme and host, and a path URLComponents encodes itself.
		return parts.url ?? URL(string: "\(Self.scheme)://servers")!
	}

	/// The sidebar page it lives on, if any (approvals open a panel, settings their own window).
	var page: Page? {
		switch self {
		case .servers: .servers
		case .activity: .activity
		case .agents: .agents
		case .discover: .discover
		case .approvals, .settings: nil
		}
	}
}

/// The sheets a menu command or a button anywhere can open on the main window.
enum AppSheet: String, Identifiable {
	case addServer
	case importServers
	var id: Self { self }
}
