import AppKit
import ImageIO
import Observation
import SwiftUI
import LocalAuthentication

/// The sections of the main window: Plugboard's pages, then its settings, as System Settings groups
/// its sidebar.
enum Page: String, CaseIterable, Identifiable {
	case overview = "Overview"
	case servers = "Servers"
	case activity = "Activity"
	case agents = "Agents"
	case discover = "Discover"
	case general = "General"
	case approvals = "Approvals"
	case access = "Agent Access"
	var id: Self { self }

	var symbol: String {
		switch self {
		case .overview: "square.grid.2x2.fill"
		case .servers: "server.rack"
		case .activity: "waveform.path.ecg"
		case .agents: "sparkles"
		case .discover: "safari"
		case .general: "gearshape.fill"
		case .approvals: "hand.raised.fill"
		case .access: "lock.shield.fill"
		}
	}

	/// The color of the tile behind its icon in the sidebar.
	var tint: Color {
		switch self {
		case .overview: .green
		case .servers: .blue
		case .activity: .pink
		case .agents: .purple
		case .discover: .teal
		case .general: .gray
		case .approvals: .orange
		case .access: .indigo
		}
	}

	/// A settings page, in the sidebar's second group.
	var isSetting: Bool { self == .general || self == .approvals || self == .access }

	/// More words the sidebar's search finds it by.
	var keywords: [String] {
		switch self {
		case .overview: ["home", "summary", "today", "stats", "dashboard", "needs you"]
		case .servers: ["mcp", "tools", "sign in", "secrets"]
		case .activity: ["runs", "scripts", "calls", "traces", "log"]
		case .agents: ["connect", "claude", "codex", "cursor", "pi", "devin", "windsurf", "t3 code"]
		case .discover: ["registry", "add", "install"]
		case .general: ["dock", "menu bar", "login", "daemon", "config", "logs", "port"]
		case .approvals: ["policy", "ask", "allow", "block", "rules"]
		case .access: ["lock", "locked", "unlock", "agents", "change", "settings", "security"]
		}
	}

	/// Its part of a plugboard://settings link: none for General.
	var settingsSlug: String? {
		switch self {
		case .approvals: "approvals"
		case .access: "agent-access"
		default: nil
		}
	}
}

/// A place in the main window, for Back and Forward: a page, and on Servers the server whose page
/// is open (none for the list).
struct Place: Equatable {
	var page: Page
	var server: String?
}

/// Everything the windows and the menu show, kept fresh by polling the daemon. One instance for the app.
@MainActor @Observable
final class Store {
	static let shared = Store()

	enum DaemonState: Equatable {
		case checking
		case offline
		case online(version: String)
	}

	private(set) var daemon: DaemonState = .checking
	private(set) var servers: [Server] = [] {
		didSet {
			serversByName = Dictionary(servers.map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
			serversByPrefix = Dictionary(servers.map { ($0.toolPrefix, $0) }, uniquingKeysWith: { first, _ in first })
			// A name with "__" in it can't be found by the tool id's first "__".
			oddlyNamed = servers.filter { $0.toolPrefix.dropLast(2).contains("__") }
		}
	}
	private var serversByName: [String: Server] = [:]
	private var serversByPrefix: [String: Server] = [:]
	private var oddlyNamed: [Server] = []

	/// A server by name, without scanning the list (trace rows ask once each).
	func server(named name: String) -> Server? { serversByName[name] }
	/// A server's name for showing, from its id: "ClickHouse Cloud" for clickhouse-cloud. Plugboard's own tools are Plugboard's.
	func title(of name: String) -> String { serversByName[name]?.displayName ?? (name == "plugboard" ? "Plugboard" : name) }

	/// Load what search looks through, when a search starts (again after 30 seconds).
	func loadSearch() async {
		guard let client, searchLoaded.map({ $0.timeIntervalSinceNow < -30 }) ?? true else { return }
		searchLoaded = .now
		loadingSearch = catalog.isEmpty && searchRuns.isEmpty
		defer { loadingSearch = false }
		do {
			let tools = try await client.get("api/catalog") as Lossy<CatalogEntry>
			// Recipes have no page here; agents run them.
			let found = tools.items.filter { $0.server != "recipes" }
			if found != catalog { catalog = found }
		} catch {
			Log.daemon.error("Catalog for search failed: \(describe(error), privacy: .public)")
		}
		do {
			let runs = try await client.get("api/log", query: [URLQueryItem(name: "limit", value: "500")]) as Lossy<Execution>
			var seen = Set<String>()
			searchRuns = runs.items.filter { seen.insert($0.id).inserted }
		} catch {
			Log.daemon.error("Runs for search failed: \(describe(error), privacy: .public)")
		}
	}

	/// Open a tool found by search: its server's page, filtered to it.
	func openTool(_ tool: CatalogEntry) {
		pendingToolFilter = tool.name
		navigate(to: .servers(tool.server))
	}

	/// Open a run found by search in Activity, pinned at the top when it is older than the ones listed.
	func openRun(_ run: Execution) {
		pinnedRun = allRuns.contains { $0.id == run.id } ? nil : run
		navigate(to: .activity(run.id))
	}

	/// Every run Activity lists, newest first: the latest, the older ones loaded on request, and a run
	/// opened from search above them all when it is older still.
	var allRuns: [Execution] {
		let latest = Set(activity.map(\.id))
		var runs = activity + olderActivity.filter { !latest.contains($0.id) }
		if let pinned = pinnedRun, !runs.contains(where: { $0.id == pinned.id }) { runs.insert(pinned, at: 0) }
		return runs
	}

	/// Load the last 24 hours' totals for Overview's cards.
	/// What keeps failing, repeating, or returning too much in the last 24 hours (`/api/insights`), for Overview.
	private(set) var insights: Insights?

	func loadInsights() async {
		guard let client else { return }
		do {
			let found = try await client.get("api/insights", query: [URLQueryItem(name: "since", value: "24h")]) as Insights
			if found != insights { insights = found }
		} catch {
			Log.daemon.error("Insights failed: \(describe(error), privacy: .public)")
		}
	}

	func loadActivityStats() async {
		guard let client else { return }
		// On the hour, so each bar of the chart is one whole hour.
		let hour = Calendar.current.dateInterval(of: .hour, for: .now)?.start ?? .now
		let since = hour.addingTimeInterval(-23 * 3600).timeIntervalSince1970 * 1000
		do {
			let stats = try await client.get("api/log/stats", query: [URLQueryItem(name: "since", value: String(Int(since)))]) as ActivityStats
			if stats != activityStats { activityStats = stats }
		} catch {
			Log.daemon.error("Activity totals failed: \(describe(error), privacy: .public)")
		}
	}

	/// Load the 50 runs before the oldest one listed.
	func loadOlderActivity() async {
		guard let client, let oldest = (olderActivity.last ?? activity.last)?.startedAt else { return }
		do {
			let runs = try await client.get("api/log", query: [URLQueryItem(name: "limit", value: "50"), URLQueryItem(name: "before", value: String(Int(oldest)))]) as Lossy<Execution>
			let known = Set(allRuns.map(\.id))
			olderActivity += runs.items.filter { !known.contains($0.id) }
			hasOlderActivity = runs.items.count == 50
		} catch {
			report("Couldn’t load older runs", describe(error)) { await self.loadOlderActivity() }
		}
	}

	/// The server a tool id belongs to (linear__list_issues → linear), without scanning the list: a
	/// page of runs asks for every tool chip.
	func server(forTool id: String) -> Server? {
		if let end = id.range(of: "__"), let server = serversByPrefix[String(id[..<end.upperBound])] { return server }
		return oddlyNamed.first { id.hasPrefix($0.toolPrefix) }
	}
	private(set) var activity: [Execution] = []
	/// Whether the runs have been read once: before that, none means "not known", not "never ran".
	private(set) var activityLoaded = false
	/// Runs older than `activity`, loaded when asked for, and whether there may be more.
	private(set) var olderActivity: [Execution] = []
	private(set) var hasOlderActivity = true
	/// The last 24 hours' totals, while Activity is open.
	private(set) var activityStats: ActivityStats?
	private(set) var agents: [AgentClient] = []
	/// The stdio command agents run to reach Plugboard (from `plug connect`).
	private(set) var agentCommand: [String] = []
	/// Server icons from the daemon, by server name.
	private(set) var icons: [String: NSImage] = [:]
	/// Icons for registry entries, by the URL they were loaded from.
	private(set) var siteIcons: [String: NSImage] = [:]
	private var siteIconsAsked: Set<String> = []
	/// Loaded traces, by trace id.
	private(set) var traces: [String: Trace] = [:]
	private var tracesLoading: Set<String> = []
	private var traceOrder: [String] = []
	/// MCP Registry lists by search, "" for the popular list. A list shows at once when Discover opens
	/// and is read again in the background once it is old (see `loadRegistry`).
	private(set) var registry: [String: RegistryList] = [:]
	private(set) var registryErrors: [String: String] = [:]
	private(set) var registryLoading: Set<String> = []
	/// Each server's tools, loaded when its page opens.
	private(set) var tools: [String: [ToolInfo]] = [:]
	/// Each server's safety review, loaded with its tools.
	private(set) var reviews: [String: ServerReview] = [:]
	/// Skills each server publishes, from its last refresh.
	private(set) var skills: [String: [SkillInfo]] = [:]
	/// Event types servers offer, and the subscriptions Plugboard follows (long-polled from `/api/events`).
	private(set) var eventTypes: [EventTypeInfo] = []
	private(set) var eventSubscriptions: [EventSubscriptionInfo] = []
	private var eventsLoop: Task<Void, Never>?
	/// The policy for tools no rule names: auto, allow, ask, or deny.
	private(set) var policyDefault = "auto"
	/// Whether agents may change Plugboard's settings: open, ask, or locked. Set only here, in the app.
	/// Nil until the daemon has said: the switch waits, so a change can't be judged against a guess.
	private(set) var agentChanges: String?
	/// Servers with a browser sign-in in progress.
	private(set) var signingIn: Set<String> = []
	/// The page of each sign-in in progress, to open again after its tab was closed.
	private(set) var signInPages: [String: URL] = [:]
	/// Servers being connected again because the user asked.
	private(set) var retrying: Set<String> = []
	private(set) var refreshing = false
	private(set) var startingDaemon = false
	private(set) var busyAgents: Set<String> = []
	/// Tool calls waiting for the user's answer, oldest first (long-polled from the daemon).
	private(set) var approvals: [Approval] = []
	/// Questions from upstream servers waiting for the user's answer, oldest first (the same long poll).
	private(set) var questions: [Question] = []
	/// Everything waiting for the user in the approval panel.
	var waitingCount: Int { approvals.count + questions.count }
	/// Tools Plugboard learned to allow from the user's answers, newest first, until kept or undone.
	private(set) var learned: [LearnedRule] = []
	/// "Allow for 8 hours" grants still running, soonest to end first.
	private(set) var grants: [Grant] = []
	/// Learned tools already announced, so each gets one notification.
	private var announcedLearned: Set<String>?
	/// The agents whose own windows are asking the user right now, one entry per request.
	private(set) var waitingInAgents: [String] = []
	/// Scripts and calls running now (long-polled from `/api/running`), oldest first.
	private(set) var running: [LiveRun] = []
	private var runningLoop: Task<Void, Never>?
	/// The last thing that failed, shown as a banner until dismissed or timed out.
	var problem: Problem?
	/// Loads that failed, shown in place with Try Again.
	private(set) var toolsError: [String: String] = [:]
	private(set) var traceErrors: [String: String] = [:]
	private(set) var agentsError: PlugFailure?
	/// Whether the plug command is where the app looks for it. Without it nothing can start Plugboard.
	private(set) var plugInstalled = true
	/// Whether this app carries a plug to install, so nobody needs a terminal.
	private(set) var carriesPlug = PlugInstaller.bundled != nil
	private(set) var installingPlug = false

	/// Where the window is: the sidebar page, restored at launch (PLUGBOARD_SECTION overrides it).
	/// Change it with `go(to:)`, so Back and Forward know.
	private(set) var section: Page? = Store.restoredSection() {
		didSet { UserDefaults.standard.set(section?.rawValue, forKey: "lastSection") }
	}
	/// The places Back and Forward lead to, nearest last.
	private(set) var backList: [Place] = []
	private(set) var forwardList: [Place] = []
	var canGoBack: Bool { !backList.isEmpty }
	var canGoForward: Bool { !forwardList.isEmpty }

	/// Where the window is now, as Back and Forward remember it.
	var place: Place { Place(page: section ?? .overview, server: section == .servers ? selectedServer : nil) }

	/// Go somewhere: where you were goes on the Back list and Forward empties, as in a browser.
	func go(to place: Place) {
		let here = self.place
		guard place != here else { return }
		backList.append(here)
		if backList.count > 50 { backList.removeFirst() }
		forwardList.removeAll()
		show(place)
	}

	func goBack() {
		guard let previous = backList.popLast() else { return }
		forwardList.append(place)
		show(previous)
	}

	func goForward() {
		guard let next = forwardList.popLast() else { return }
		backList.append(place)
		show(next)
	}

	private func show(_ place: Place) {
		section = place.page
		selectedServer = place.server
	}
	/// The server whose page is open in place of the list. None at launch (PLUGBOARD_SERVER opens one, for snapshots).
	var selectedServer: String? = ProcessInfo.processInfo.environment["PLUGBOARD_SERVER"]
	/// A sheet to open on the main window, from a menu command or a button anywhere.
	var sheet: AppSheet? = ProcessInfo.processInfo.environment["PLUGBOARD_SHEET"].flatMap { ["add": AppSheet.addServer, "import": .importServers][$0] }
	/// Discover's search, so a link can open it already searching.
	var discoverQuery = ""
	/// A run to open on the Activity page, from a link.
	var focusedRun: String?
	/// What Activity should show when it next opens (Overview's cards set it); Activity clears it.
	var activityFilter: ActivityFilter?
	/// A run opened from search that is older than the runs Activity lists: shown at its top.
	var pinnedRun: Execution?
	/// A tool opened from search: its server's page filters its tools by this name when it opens.
	var pendingToolFilter: String?
	/// What the sidebar's search looks through besides the pages: every tool, and the last 500 runs.
	private(set) var catalog: [CatalogEntry] = []
	private(set) var searchRuns: [Execution] = []
	private var searchLoaded: Date?
	/// The tools and runs a search looks through are on their way: finding nothing means little yet.
	private(set) var loadingSearch = false
	/// Set by a link to Settings; the main window opens the Settings window and clears it.

	private static func restoredSection() -> Page {
		if let forced = ProcessInfo.processInfo.environment["PLUGBOARD_SECTION"].flatMap({ Page(rawValue: $0.capitalized) }) { return forced }
		return UserDefaults.standard.string(forKey: "lastSection").flatMap(Page.init(rawValue:)) ?? .overview
	}

	private static let mismatch = "This app and Plugboard’s background service don’t match"

	private var client: DaemonClient?
	private var loop: Task<Void, Never>?
	private var approvalsLoop: Task<Void, Never>?
	private var approvalsVersion: Int?
	private var announced: Set<String> = []
	private var iconsAsked: Set<String> = []

	var endpoint: URL? { usingFixtures ? URL(string: "http://127.0.0.1:41318/mcp") : client?.mcpURL }
	/// The daemon's token, for the "connect by URL" details the user copies.
	var agentToken: String? { usingFixtures ? "made-up" : client?.token }
	var enabledServers: [Server] { servers.filter(\.enabled) }
	var needsUser: [Server] { servers.filter(\.needsUser) }
	var readyServers: [Server] { servers.filter { $0.enabled && $0.usable == true } }
	var connectedAgents: [AgentClient] { agents.filter(\.connected) }

	func start() {
		guard loop == nil else { return }
		if Fixtures.requested {
			load(ProcessInfo.processInfo.environment["PLUGBOARD_FIXTURES"] == "demo" || Gallery.requested ? Fixtures.demo() : Fixtures.stress())
			return
		}
		Notifier.setUp()
		approvalsLoop = Task { await watchApprovals() }
		runningLoop = Task { await watchRunning() }
		eventsLoop = Task { await watchEvents() }
		// PLUGBOARD_DEMO_APPROVAL shows a sample request (for snapshots of the panel).
		if ProcessInfo.processInfo.environment["PLUGBOARD_DEMO_APPROVAL"] != nil { approvals = [Approval.demo]; ApprovalPanel.shared.show() }
		// PLUGBOARD_DEMO_QUESTION shows a sample form and a sample link (for snapshots of the panel); =link shows the link first.
		if let demo = ProcessInfo.processInfo.environment["PLUGBOARD_DEMO_QUESTION"] {
			questions = demo == "link" ? Question.demos.reversed() : Question.demos
			ApprovalPanel.shared.show()
		}
		// PLUGBOARD_DEMO_PROBLEM shows a sample banner (for snapshots).
		if ProcessInfo.processInfo.environment["PLUGBOARD_DEMO_PROBLEM"] != nil {
			problem = Problem(title: "Couldn’t refresh the servers", detail: "Plugboard didn’t answer in time.", action: Problem.Action(label: "Try Again") {})
		}
		loop = Task {
			await loadAgents()
			await update()
			// Discover opens at once: the popular list is read before anyone asks (after the servers,
			// which decide its Added marks).
			Task { await loadRegistry("") }
			while !Task.isCancelled {
				try? await Task.sleep(for: .seconds(signingIn.isEmpty ? 5 : 1))
				await update()
			}
		}
	}

	/// One poll. Each value is set only when it changed: setting an observed value redraws everything
	/// that reads it, even when it is equal, and this runs every few seconds.
	func update() async {
		if client == nil {
			client = await DaemonClient.find()
			let installed = Paths.plug != nil
			if installed != plugInstalled { plugInstalled = installed }
		}
		guard let client else {
			if daemon != .offline { daemon = .offline }
			return
		}
		do {
			let status: DaemonStatus = try await client.get("api/status")
			failedPolls = 0
			if status.servers != servers {
				// A server that changes group (signed in, turned off) moves there instead of jumping.
				if servers.isEmpty { servers = status.servers } else { withAnimation(Motion.standard) { servers = status.servers } }
			}
			if let level = status.policy?.level, level != policyDefault { policyDefault = level }
			if let mode = status.agentChanges, mode != agentChanges { agentChanges = mode }
			let online = DaemonState.online(version: status.version)
			if daemon != online { daemon = online }
			for server in servers where !iconsAsked.contains(server.name) {
				iconsAsked.insert(server.name)
				Task { await loadIcon(server.name) }
			}
		} catch {
			pollFailed(error)
			return
		}
		// Its own request: when the runs can't be read, the servers above still update.
		do {
			let runs = try await client.get("api/log", query: [URLQueryItem(name: "limit", value: "50")]) as Lossy<Execution>
			var seen = Set<String>()
			let unique = runs.items.filter { seen.insert($0.id).inserted }
			// Not animated: sliding every row down for each new run moves the whole page.
			if unique != activity { activity = unique }
			if !activityLoaded { activityLoaded = true }
		} catch {
			Log.daemon.error("Runs failed: \(describe(error), privacy: .public)")
		}
		if section == .activity || section == .agents { await loadActivityStats() }
	}

	/// Polls that failed in a row. A busy daemon can miss one; the window shows it as stopped only
	/// when it refuses the connection or rejects the token, or after three misses.
	private var failedPolls = 0

	private func pollFailed(_ error: Error) {
		Log.daemon.error("Status failed: \(describe(error), privacy: .public)")
		if error is DecodingError {
			// It runs, but speaks a different version: say so once and keep what is on screen.
			if problem?.title != Self.mismatch { report(Self.mismatch, describe(error)) }
			return
		}
		failedPolls += 1
		let refused = (error as? URLError).map { [.cannotConnectToHost, .cannotFindHost, .networkConnectionLost].contains($0.code) } ?? false
		let rejected = (error as? DaemonError)?.status == 401
		guard refused || rejected || failedPolls >= 3 else { return }
		// Stopped, or restarted with a new token: find it again next time.
		client = nil
		if daemon != .offline { daemon = .offline }
	}

	// MARK: Problems and navigation

	/// Show what failed as a banner, with a way to try again when there is one, and log it.
	func report(_ title: String, _ detail: String?, label: String = "Try Again", retry: (@MainActor () async -> Void)? = nil) {
		Log.actions.error("\(title, privacy: .public): \(detail ?? "", privacy: .public)")
		withAnimation(Motion.standard) {
			problem = Problem(title: title, detail: detail, action: retry.map { Problem.Action(label: label, run: $0) })
		}
	}

	func dismissProblem() {
		withAnimation(Motion.standard) { problem = nil }
	}

	/// Go to a place in the app. Every link, menu command, and button that moves the window uses this.
	func navigate(to route: Route) {
		Log.app.info("Navigate to \(route.url.absoluteString, privacy: .public)")
		if let page = route.page {
			if case let .servers(name) = route { go(to: Place(page: page, server: name)) } else { go(to: Place(page: page)) }
		}
		switch route {
		case .overview, .servers: break
		case let .activity(run): focusedRun = run
		case let .discover(query): discoverQuery = query ?? ""
		case .agents: break
		case .approvals: if waitingCount > 0 { ApprovalPanel.shared.show() }
		case .settings: break
		}
	}

	/// A plugboard:// link, from a sign-in page, a notification, or another app.
	func open(_ url: URL) {
		guard let route = Route(url: url) else {
			Log.app.error("Unknown link \(url.absoluteString, privacy: .public)")
			return
		}
		navigate(to: route)
		Task { await update() }
	}

	private func loadIcon(_ name: String) async {
		guard let client, let data = try? await client.data("api/icons/\(DaemonClient.part(name))"), let image = await Self.icon(from: data) else { return }
		icons[name] = image
	}

	/// A registry entry's icon: its own icon URL when it has one, else its site's icon via the daemon.
	func loadSiteIcon(icon: String?, site: String?) async {
		let key = icon ?? site ?? ""
		guard !key.isEmpty, !siteIconsAsked.contains(key) else { return }
		siteIconsAsked.insert(key)
		if let icon, let url = URL(string: icon), url.scheme == "https",
		   let (data, response) = try? await URLSession.shared.data(from: url),
		   (response as? HTTPURLResponse)?.statusCode == 200, data.count < 1_000_000, let image = await Self.icon(from: data) {
			siteIcons[key] = image
			return
		}
		if let site, let client, let data = try? await client.data("api/site-icon", query: [URLQueryItem(name: "url", value: site)]), let image = await Self.icon(from: data) {
			siteIcons[key] = image
		}
	}

	/// An icon at most 256 pixels across, decoded off the main thread: a server can send a huge
	/// image, and every row would otherwise scale it on each redraw. What ImageIO can't read (SVG)
	/// loads as it is.
	static func icon(from data: Data) async -> NSImage? {
		if let small = await Task.detached(priority: .utility, operation: { bitmap(data, maxPixels: 256) }).value {
			return NSImage(cgImage: small.image, size: NSSize(width: small.image.width, height: small.image.height))
		}
		return data.count < 2_000_000 ? NSImage(data: data) : nil
	}

	/// A decoded bitmap, handed from a background thread to the main one.
	struct Bitmap: @unchecked Sendable { let image: CGImage }

	/// The largest picture in the file (an .ico holds several sizes), scaled down to `maxPixels`.
	nonisolated static func bitmap(_ data: Data, maxPixels: Int) -> Bitmap? {
		guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0 else { return nil }
		let largest = (0..<CGImageSourceGetCount(source)).max { a, b in
			func width(_ index: Int) -> Int { (CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any])?[kCGImagePropertyPixelWidth] as? Int ?? 0 }
			return width(a) < width(b)
		} ?? 0
		let options: [CFString: Any] = [
			kCGImageSourceCreateThumbnailFromImageAlways: true,
			kCGImageSourceCreateThumbnailWithTransform: true,
			kCGImageSourceThumbnailMaxPixelSize: maxPixels,
		]
		return CGImageSourceCreateThumbnailAtIndex(source, largest, options as CFDictionary).map(Bitmap.init)
	}

	/// A registry list, kept here so Discover shows it at once on every visit. It is read again only
	/// when it is over 10 minutes old or the servers changed since (its Added marks depend on them);
	/// meanwhile the old one stays on screen. `plug discover` keeps its own copy on disk too, so even
	/// a read after launch is quick.
	func loadRegistry(_ query: String, force: Bool = false) async {
		guard !usingFixtures else { return }
		let names = Set(servers.map(\.name))
		if !force, let known = registry[query], known.servers == names, known.fetched.timeIntervalSinceNow > -600 { return }
		guard !registryLoading.contains(query) else { return }
		registryLoading.insert(query)
		registryErrors[query] = nil
		defer { registryLoading.remove(query) }
		// The popular list at hand shows at once, however old; the current one takes its place.
		if query.isEmpty, registry[query] == nil, let atHand = try? await plugJSON(["discover", "--cached"], as: DiscoverList.self), !atHand.entries.isEmpty {
			registry[query] = RegistryList(entries: atHand.entries, fetched: .distantPast, servers: names)
		}
		do {
			let list = try await plugJSON(["discover"] + (query.isEmpty ? [] : ["--", query]), as: DiscoverList.self)
			registry[query] = RegistryList(entries: list.entries, fetched: .now, servers: names)
		} catch {
			registryErrors[query] = describe(error)
		}
	}

	func refresh() async {
		guard let client, !refreshing else { return }
		refreshing = true
		defer { refreshing = false }
		do {
			let _: [RefreshOutcome] = try await client.post("api/refresh")
		} catch {
			report("Couldn’t refresh the servers", describe(error)) { await self.refresh() }
		}
		// Servers that had no icon may have one now (a new sign-in, a server back up).
		iconsAsked = Set(icons.keys)
		await update()
		await loadAgents()
	}

	/// Connect one server again from the start, and load its tools.
	func retry(_ server: String) async {
		guard let client, !retrying.contains(server) else { return }
		retrying.insert(server)
		defer { retrying.remove(server) }
		do {
			// A server that fails again says why in its status, read below.
			let _: [RefreshOutcome] = try await client.post("api/refresh", json: Reconnect(servers: [server], reset: true))
		} catch {
			report("Couldn’t reconnect \(title(of: server))", describe(error)) { await self.retry(server) }
		}
		iconsAsked.remove(server)
		await update()
		await loadTools(server)
	}

	func loadTrace(_ id: String) async {
		guard traces[id] == nil, !tracesLoading.contains(id), let client else { return }
		tracesLoading.insert(id)
		defer { tracesLoading.remove(id) }
		do {
			traces[id] = try await client.get("api/traces/\(DaemonClient.part(id))") as Trace
			traceErrors[id] = nil
			// A trace can be megabytes: keep the 40 loaded last.
			traceOrder.append(id)
			if traceOrder.count > 40 { traces[traceOrder.removeFirst()] = nil }
		} catch {
			Log.daemon.error("Trace \(id, privacy: .public) failed: \(describe(error), privacy: .public)")
			traceErrors[id] = describe(error)
		}
	}

	func retryTrace(_ id: String) async {
		traceErrors[id] = nil
		await loadTrace(id)
	}

	// MARK: Turning things on and off

	func loadTools(_ server: String) async {
		guard let client else { return }
		let query = [URLQueryItem(name: "server", value: server)]
		do {
			// Read one by one, and each id once: a server can list a tool twice.
			let list = try await client.get("api/tools", query: query) as Lossy<ToolInfo>
			var seen = Set<String>()
			tools[server] = list.items.filter { seen.insert($0.id).inserted }
			toolsError[server] = nil
		} catch {
			Log.daemon.error("Tools of \(server, privacy: .public) failed: \(describe(error), privacy: .public)")
			toolsError[server] = describe(error)
			return
		}
		do {
			// Read one by one: one odd entry mustn't hide the others.
			skills[server] = (try await client.get("api/skills", query: query) as Lossy<SkillInfo>).items
		} catch {
			// Extra too, and an older daemon has no skills.
			Log.daemon.error("Skills of \(server, privacy: .public) failed: \(describe(error), privacy: .public)")
		}
		do {
			reviews[server] = try await client.get("api/review", query: query) as ServerReview
		} catch {
			// The review is extra: the page works without it.
			Log.daemon.error("Review of \(server, privacy: .public) failed: \(describe(error), privacy: .public)")
		}
	}

	/// Apply review suggestions (all, or the ones named). Each only makes a tool stricter.
	func applySuggestions(_ server: String, ids: [String] = []) async {
		await change(["review", server, "--apply"] + ids, tools: server, failure: "Couldn’t apply the suggestion")
	}

	func setEnabled(_ server: String, _ on: Bool) async {
		await change([on ? "enable" : "disable", server], tools: server, failure: on ? "Couldn’t turn on \(title(of: server))" : "Couldn’t turn off \(title(of: server))")
	}

	func setReadOnly(_ server: String, _ on: Bool) async {
		await change(["edit", server, on ? "--read-only" : "--writable"], tools: server, failure: on ? "Couldn’t make \(title(of: server)) read-only" : "Couldn’t make \(title(of: server)) writable")
	}

	func setNote(_ server: String, _ note: String) async {
		let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
		await change(trimmed.isEmpty ? ["edit", server, "--no-note"] : ["edit", server, "--note", trimmed], tools: nil, failure: "Couldn’t save the note")
	}

	/// Give a server that moved its new address (`plug edit --url`, which drops the sign-in that belongs to
	/// the old one), then connect to it. Returns the CLI's message when it failed.
	func setURL(_ server: String, _ url: String) async -> String? {
		let result = await runPlug(["edit", server, "--url", url, "--no-connect"])
		guard result.ok else { return result.message }
		// The daemon reads the config again a moment after it changes.
		try? await Task.sleep(for: .milliseconds(450))
		Task { await retry(server) }
		return nil
	}

	/// One tool, or several ids and patterns (server__delete_*), on or off.
	func setTools(_ ids: [String], server: String, on: Bool) async {
		// Flip the switches at once; the reload below confirms or corrects them.
		if var list = tools[server] {
			for index in list.indices where ids.contains(list[index].id) { list[index].on = on }
			tools[server] = list
		}
		await change(["tools", on ? "on" : "off"] + ids, tools: server, failure: on ? "Couldn’t turn the tool on" : "Couldn’t turn the tool off")
	}

	/// A rule for exactly this tool, or nil to remove it and fall back to the default.
	func setPolicy(_ tool: ToolInfo, server: String, level: String?) async {
		if let level {
			await change(["policy", "set", tool.id, level], tools: server, failure: "Couldn’t change \(tool.title ?? tool.name)")
		} else if tool.rule != nil {
			await change(["policy", "rm", tool.id], tools: server, failure: "Couldn’t change \(tool.title ?? tool.name)")
		}
	}

	/// Change whether agents may change settings. Loosening it (locked to ask, ask to open) first asks
	/// for Touch ID or the Mac's password, so it takes the person at the Mac, not a script.
	func setAgentChanges(_ mode: String) async {
		guard let current = agentChanges, mode != current, let client else { return }
		let strictness = ["open": 0, "ask": 1, "locked": 2]
		if (strictness[mode] ?? 0) < (strictness[current] ?? 2) {
			let context = LAContext()
			do {
				let reason = mode == "open" ? "let agents change Plugboard’s settings again" : "let agents ask to change Plugboard’s settings"
				guard try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) else { return }
			} catch {
				// Cancelled, or no way to authenticate: the lock stays as it was.
				if (error as? LAError)?.code != .userCancel { report("Couldn’t unlock", describe(error)) }
				return
			}
		}
		do {
			let state: LockState = try await client.post("api/lock", ["mode": mode])
			agentChanges = state.agentChanges
		} catch {
			report("Couldn’t change what agents may do", describe(error)) { await self.setAgentChanges(mode) }
		}
	}

	func setDefaultPolicy(_ level: String) async {
		await change(["policy", "default", level], tools: nil, failure: "Couldn’t change the default")
		for server in tools.keys { await loadTools(server) }
	}

	/// Run a `plug` command that edits the config, then read the result back from the daemon,
	/// which reloads the file a moment after it changes.
	private func change(_ arguments: [String], tools server: String?, failure title: String) async {
		let result = await runPlug(arguments)
		if !result.ok { report(title, result.message) { await self.change(arguments, tools: server, failure: title) } }
		try? await Task.sleep(for: .milliseconds(450))
		await update()
		if let server { await loadTools(server) }
	}

	// MARK: Sign-in, secrets, servers

	/// Opens Plugboard's own page for the sign-in, which says where it goes, then waits for the result.
	func signIn(_ server: String) async {
		guard let client, !signingIn.contains(server) else { return }
		signingIn.insert(server)
		defer {
			signingIn.remove(server)
			signInPages[server] = nil
		}
		do {
			let start: SignInStart = try await client.post("api/auth/start", ["server": server])
			guard let url = URL(string: start.startUrl ?? start.authorizationUrl) else { throw DaemonError(message: "The daemon returned no sign-in page") }
			signInPages[server] = url
			NSWorkspace.shared.open(url)
			let deadline = Date.now.addingTimeInterval(10 * 60)
			while Date.now < deadline {
				try await Task.sleep(for: .seconds(1))
				let flow: SignInFlow = try await client.get("api/auth/flows/\(DaemonClient.part(start.flowId))")
				if flow.status == "done" { break }
				// Cancelled on the page or failed: the page already said why.
				if flow.status == "error" { break }
			}
		} catch is CancellationError {
		} catch {
			report("Couldn’t sign in to \(title(of: server))", describe(error)) { await self.signIn(server) }
		}
		iconsAsked.remove(server)
		await update()
	}

	/// Saves through `plug secret set`, which also reconnects the servers that use the secret.
	func setSecret(_ name: String, value: String) async {
		let result = await runPlug(["secret", "set", name], input: value)
		// No Try Again: the value isn't kept around.
		if !result.ok { report("Couldn’t save \(name)", result.message) }
		await update()
	}

	/// `plug add …`; returns the CLI's message when it failed.
	func addServer(_ arguments: [String], input: String? = nil) async -> String? {
		let result = await runPlug(["add"] + arguments, input: input)
		await update()
		return result.ok ? nil : result.message
	}

	func removeServer(_ name: String) async {
		let result = await runPlug(["rm", name])
		if !result.ok { report("Couldn’t remove \(title(of: name))", result.message) { await self.removeServer(name) } }
		await update()
	}

	/// Install the plug this app carries, then start Plugboard with it (or start it again, when an older one runs).
	func installPlug() async {
		guard let bundled = PlugInstaller.bundled, !installingPlug else { return }
		installingPlug = true
		defer { installingPlug = false }
		do {
			// 90 MB: off the main thread.
			try await Task.detached { try PlugInstaller.install(bundled) }.value
		} catch {
			report("Couldn’t install the plug command", describe(error)) { await self.installPlug() }
			return
		}
		plugInstalled = Paths.plug != nil
		if FileManager.default.fileExists(atPath: Paths.launchAgent.path(percentEncoded: false)) { await restartDaemon() } else { await startDaemon() }
		await loadAgents()
	}

	func startDaemon() async {
		startingDaemon = true
		defer { startingDaemon = false }
		let installed = FileManager.default.fileExists(atPath: Paths.launchAgent.path(percentEncoded: false))
		let result = await runPlug(["daemon", installed ? "start" : "install"])
		if !result.ok { report("Couldn’t start Plugboard", result.message) { await self.startDaemon() } }
		client = nil
		await update()
	}

	/// Stop and start the background service: one that doesn't answer, or an older one still running
	/// after an update.
	func restartDaemon() async {
		guard !startingDaemon else { return }
		startingDaemon = true
		defer { startingDaemon = false }
		let result = await runPlug(["daemon", "restart"])
		if !result.ok { report("Couldn’t restart Plugboard", result.message) { await self.restartDaemon() } }
		client = nil
		await update()
	}

	// MARK: Agents and import

	func loadAgents() async {
		guard !usingFixtures else { return }
		do {
			let list = try await plugJSON(["connect"], as: AgentList.self)
			agents = list.clients
			agentCommand = list.command
			agentsError = nil
		} catch {
			Log.actions.error("Agents failed: \(describe(error), privacy: .public)")
			agentsError = PlugFailure(error)
		}
	}

	func setAgent(_ id: String, connected: Bool) async {
		busyAgents.insert(id)
		defer { busyAgents.remove(id) }
		let result = await runPlug(["connect", id] + (connected ? [] : ["--undo"]))
		if !result.ok {
			let label = agents.first { $0.id == id }?.label ?? id
			report(connected ? "Couldn’t connect \(label)" : "Couldn’t disconnect \(label)", result.message) { await self.setAgent(id, connected: connected) }
		}
		await loadAgents()
	}

	/// Quit a desktop agent politely and open it again, so it reads its config and loads Plugboard.
	func restartAgent(_ agent: AgentClient) async {
		guard let bundle = AgentIcon.bundles[agent.id],
		      let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { return }
		busyAgents.insert(agent.id)
		defer { busyAgents.remove(agent.id) }
		for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundle) { app.terminate() }
		for _ in 0..<40 where !NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty {
			try? await Task.sleep(for: .milliseconds(250))
		}
		do {
			_ = try await NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
		} catch {
			report("Couldn’t reopen \(agent.label)", describe(error)) { await self.restartAgent(agent) }
		}
		try? await Task.sleep(for: .seconds(1))
		await loadAgents()
	}

	func importCandidates() async throws -> ImportList {
		if usingFixtures {
			if let error = Gallery.hooks?.importError { throw DaemonError(message: error, status: nil) }
			if let found = Gallery.hooks?.candidates { return found }
			try await Task.sleep(for: .seconds(3_600))
		}
		return try await plugJSON(["import"], as: ImportList.self)
	}

	/// `plug import <names>`; returns the CLI's message when it failed.
	func importServers(_ names: [String]) async -> String? {
		let result = await runPlug(["import"] + names)
		await update()
		return result.ok ? nil : result.message
	}

	// MARK: Approvals

	/// Waits on the daemon's long poll, so a request shows up the moment an agent makes it.
	private func watchApprovals() async {
		while !Task.isCancelled {
			guard let client else {
				try? await Task.sleep(for: .seconds(2))
				continue
			}
			do {
				var query = [URLQueryItem(name: "wait", value: "1")]
				if let approvalsVersion { query.append(URLQueryItem(name: "after", value: String(approvalsVersion))) }
				let list: ApprovalList = try await client.get("api/approvals", query: query, timeout: 40)
				approvalsVersion = list.version
				show(list.pending, list.questions)
				showStanding(list.learned, list.grants)
			} catch {
				approvalsVersion = nil
				try? await Task.sleep(for: .seconds(2))
			}
		}
	}

	/// Event types, subscriptions, and new events, long-polled. Events that came in while the app runs
	/// are notified when their subscription says so; the ones from before are not.
	private func watchEvents() async {
		var version: Int?
		var seen: Int?
		while !Task.isCancelled {
			guard let client else {
				try? await Task.sleep(for: .seconds(2))
				continue
			}
			do {
				var query = [URLQueryItem(name: "wait", value: "1")]
				if let version { query.append(URLQueryItem(name: "after", value: String(version))) }
				if let seen { query.append(URLQueryItem(name: "seq", value: String(seen))) }
				let feed: EventFeed = try await client.get("api/events", query: query, timeout: 40)
				version = feed.version
				if feed.types != eventTypes { eventTypes = feed.types }
				if feed.subscriptions != eventSubscriptions { withAnimation(Motion.quick) { eventSubscriptions = feed.subscriptions } }
				if seen != nil {
					let notified = Set(feed.subscriptions.filter(\.notify).map(\.id))
					let fresh = feed.events.filter { notified.contains($0.subscription) }
					if !fresh.isEmpty { Notifier.post(events: fresh) }
				}
				seen = max(seen ?? 0, feed.lastSeq)
			} catch {
				version = nil
				// An older daemon has no /api/events: try again now and then.
				try? await Task.sleep(for: .seconds(5))
			}
		}
	}

	/// Follow an event type with no arguments (the server page's switch), or turn its subscription on or off.
	func follow(_ type: EventTypeInfo, _ on: Bool) async {
		guard let client else { return }
		do {
			if let existing = eventSubscriptions.first(where: { $0.server == type.server && $0.name == type.name && $0.arguments.isEmpty }) {
				let _: EventSubscriptionInfo = try await client.post("api/events/subscriptions/\(DaemonClient.part(existing.id))", json: ["enabled": on])
			} else if on {
				let made: EventSubscriptionInfo = try await client.post("api/events/subscriptions", json: EventFollow(server: type.server, name: type.name))
				if made.status == "stopped", let error = made.error { report("Couldn’t follow \(type.name)", error) }
			}
		} catch {
			report(on ? "Couldn’t follow \(type.name)" : "Couldn’t pause \(type.name)", describe(error))
		}
	}

	/// What a subscription does with each event: notify, run the user's command. Or remove it.
	func change(_ subscription: EventSubscriptionInfo, enabled: Bool? = nil, notify: Bool? = nil, command: Bool? = nil, remove: Bool = false) async {
		guard let client else { return }
		do {
			let body = EventChange(enabled: enabled, notify: notify, command: command, remove: remove ? true : nil)
			if remove {
				let _: Answered = try await client.post("api/events/subscriptions/\(DaemonClient.part(subscription.id))", json: body)
				withAnimation(Motion.quick) { eventSubscriptions.removeAll { $0.id == subscription.id } }
			} else {
				let _: EventSubscriptionInfo = try await client.post("api/events/subscriptions/\(DaemonClient.part(subscription.id))", json: body)
			}
		} catch {
			report("Couldn’t change \(subscription.name)", describe(error))
		}
	}

	private struct EventFollow: Encodable { let server: String; let name: String }
	private struct EventChange: Encodable { let enabled: Bool?; let notify: Bool?; let command: Bool?; let remove: Bool? }

	/// What the daemon says is waiting. A request it also put in the agent's own window waits there:
	/// the agent only goes on once that window is answered, so an answer here would make two. It
	/// comes here only if the user dismisses it there (the daemon then drops `askedIn`), and pops up then.
	/// Runs in progress, long-polled like approvals. A run that ends brings in the new run list at once.
	private func watchRunning() async {
		var version: Int?
		while !Task.isCancelled {
			guard let client else {
				try? await Task.sleep(for: .seconds(2))
				continue
			}
			do {
				var query = [URLQueryItem(name: "wait", value: "1")]
				if let version { query.append(URLQueryItem(name: "after", value: String(version))) }
				let list: RunningList = try await client.get("api/running", query: query, timeout: 40)
				version = list.version
				let ended = !Set(running.map(\.id)).subtracting(list.runs.map(\.id)).isEmpty
				if list.runs != running { withAnimation(Motion.quick) { running = list.runs } }
				if ended { await update() }
			} catch {
				version = nil
				if !running.isEmpty { running = [] }
				// An older daemon has no /api/running: try again now and then.
				try? await Task.sleep(for: .seconds(5))
			}
		}
	}

	private func show(_ allPending: [Approval], _ allAsked: [Question]) {
		let pending = allPending.filter { $0.askedIn == nil }
		let asked = allAsked.filter { $0.askedIn == nil }
		let elsewhere = allPending.compactMap(\.askedIn) + allAsked.compactMap(\.askedIn)
		if elsewhere != waitingInAgents { waitingInAgents = elsewhere }
		let ids = pending.map(\.id) + asked.map(\.id)
		let freshApprovals = pending.filter { !announced.contains($0.id) }
		let freshQuestions = asked.filter { !announced.contains($0.id) }
		let gone = announced.subtracting(ids)
		announced = Set(ids)
		withAnimation(Motion.quick) {
			if pending != approvals { approvals = pending }
			if asked != questions { questions = asked }
		}
		if !gone.isEmpty { Notifier.remove(Array(gone)) }
		if !freshApprovals.isEmpty || !freshQuestions.isEmpty {
			ApprovalPanel.shared.show()
			if !freshApprovals.isEmpty { Notifier.post(freshApprovals) }
			if !freshQuestions.isEmpty { Notifier.post(questions: freshQuestions) }
		}
		if waitingCount == 0 { ApprovalPanel.shared.hide() }
	}

	/// Learned tools and 8-hour grants. A tool learned while the app runs gets a notification with Undo;
	/// the ones already there when the app starts are only listed.
	private func showStanding(_ newLearned: [LearnedRule], _ newGrants: [Grant]) {
		let ids = Set(newLearned.map(\.id))
		if let announcedLearned {
			let fresh = newLearned.filter { !announcedLearned.contains($0.id) }
			if !fresh.isEmpty { Notifier.post(learned: fresh) }
			let gone = announcedLearned.subtracting(ids)
			if !gone.isEmpty { Notifier.remove(gone.map(Notifier.learnedId)) }
		}
		announcedLearned = ids
		withAnimation(Motion.quick) {
			if newLearned != learned { learned = newLearned }
			if newGrants != grants { grants = newGrants }
		}
	}

	/// "keep" leaves the learned rule and drops the notice; "undo" makes the tool ask again, by a rule of its own.
	func settle(_ rule: LearnedRule, _ action: String) async {
		withAnimation(Motion.quick) { learned.removeAll { $0.id == rule.id } }
		Notifier.remove([Notifier.learnedId(rule.id)])
		guard let client else { return }
		do {
			let _: Answered = try await client.post("api/learned/\(DaemonClient.part(rule.toolId))", ["action": action])
			if action == "undo" { await update(); await loadTools(rule.server) }
		} catch {
			answerFailed(error, action == "undo" ? "Couldn’t make \(rule.toolId) ask again" : "Couldn’t keep \(rule.toolId)")
		}
	}

	func settleLearned(toolId: String, _ action: String) async {
		if let rule = learned.first(where: { $0.toolId == toolId }) { await settle(rule, action) }
	}

	/// End an "allow for 8 hours" grant now: the agent's next call to the tool asks again.
	func stop(_ grant: Grant) async {
		withAnimation(Motion.quick) { grants.removeAll { $0.id == grant.id } }
		guard let client else { return }
		do {
			let _: Answered = try await client.post("api/grants/revoke", ["client": grant.client, "tool": grant.toolId])
		} catch {
			answerFailed(error, "Couldn’t stop \(grant.client)’s 8 hours for \(grant.toolId)")
		}
	}

	/// "once", "session" (8 hours), "always", or "deny". The request leaves the list at once; the long poll confirms.
	func answer(_ approval: Approval, _ answer: String) async {
		withAnimation(Motion.quick) { approvals.removeAll { $0.id == approval.id } }
		Notifier.remove([approval.id])
		if waitingCount == 0 { ApprovalPanel.shared.hide() }
		guard let client else { return }
		do {
			let _: Answered = try await client.post("api/approvals/\(DaemonClient.part(approval.id))", ["answer": answer, "channel": "app"])
		} catch {
			answerFailed(error, "Couldn’t answer \(approval.client)’s request")
		}
	}

	/// "accept" (with the form's values), "decline", or "cancel". Like a request, the question leaves the
	/// list at once. Its values go to the daemon and nowhere else.
	func answer(_ question: Question, _ action: String, content: [String: FormValue]? = nil) async {
		withAnimation(Motion.quick) { questions.removeAll { $0.id == question.id } }
		Notifier.remove([question.id])
		if waitingCount == 0 { ApprovalPanel.shared.hide() }
		guard let client else { return }
		do {
			let body = QuestionAnswer(action: action, content: action == "accept" && question.mode == .form ? content : nil)
			let _: Answered = try await client.post("api/questions/\(DaemonClient.part(question.id))", json: body)
		} catch {
			answerFailed(error, "Couldn’t answer \(title(of: question.server))’s question")
		}
	}

	/// A link question: open the page in the default browser, then tell the server the user went.
	func openLink(of question: Question) async {
		guard let link = question.link else { return }
		guard NSWorkspace.shared.open(link) else {
			report("Couldn’t open \(question.host ?? "the page")", "No app opened the link.")
			return
		}
		await answer(question, "accept")
	}

	/// No longer waiting (answered in the agent's own window, timed out, or cancelled) is not a
	/// failure: the card is already gone, so it is only logged.
	private func answerFailed(_ error: Error, _ title: String) {
		if let error = error as? DaemonError, error.status == 404 {
			Log.actions.info("\(title, privacy: .public): \(error.message, privacy: .public)")
			return
		}
		report(title, describe(error))
	}

	func answer(id: String, _ answer: String) async {
		if let approval = approvals.first(where: { $0.id == id }) { await self.answer(approval, answer) }
	}

	private struct RefreshOutcome: Decodable { let server: String }
	private struct Reconnect: Encodable { let servers: [String]; let reset: Bool }
	private struct Answered: Decodable { let ok: Bool }
	private struct SignInStart: Decodable { let flowId: String; let startUrl: String?; let authorizationUrl: String }
	private struct SignInFlow: Decodable { let status: String; let error: String? }

	// MARK: Fixtures

	/// Set when the window shows made-up data (PLUGBOARD_FIXTURES): nothing asks the daemon or the CLI.
	private(set) var usingFixtures = false

	/// Made-up data in place of the daemon's, for trying the app at scale (see Fixtures).
	private func load(_ fixtures: Fixtures.Load) {
		usingFixtures = true
		servers = fixtures.servers
		activity = fixtures.runs
		activityLoaded = true
		tools = fixtures.tools
		reviews = fixtures.reviews
		traces = fixtures.traces
		traceOrder = Array(fixtures.traces.keys)
		registry[""] = RegistryList(entries: fixtures.registry, fetched: .now, servers: Set(fixtures.servers.map(\.name)))
		agents = fixtures.agents
		agentCommand = ["/usr/local/bin/plug", "mcp"]
		daemon = .online(version: "fixtures")
		iconsAsked = Set(fixtures.servers.map(\.name))
		for (name, data) in fixtures.icons {
			Task { if let image = await Self.icon(from: data) { icons[name] = image } }
		}
		approvals = fixtures.approvals
		questions = fixtures.questions
		activityStats = fixtures.stats ?? ActivityStats(runs: fixtures.runs)
		insights = fixtures.insights
		running = fixtures.running
		if waitingCount > 0, !fixtures.waitingQuietly { ApprovalPanel.shared.show() }
	}

	/// One state of one screen, in place of everything on screen before (Gallery).
	func stage(_ state: Fixtures.Load, at place: Place) {
		registry = [:]
		load(state)
		if state.registryMissing { registry = [:] }
		for (query, entries) in state.searches { registry[query] = RegistryList(entries: entries, fetched: .now, servers: Set(state.servers.map(\.name))) }
		if state.loadingStats { activityStats = nil }
		daemon = state.daemon
		toolsError = state.toolsErrors
		traceErrors = state.traceErrors
		agentsError = state.agentsError
		plugInstalled = state.plugInstalled
		carriesPlug = state.carriesPlug
		installingPlug = state.installingPlug
		startingDaemon = state.startingDaemon
		loadingSearch = state.loadingSearch
		busyAgents = state.busyAgents
		signingIn = state.signingIn
		signInPages = Dictionary(uniqueKeysWithValues: state.signingIn.map { ($0, Route.servers($0).url) })
		registryErrors = state.registryErrors
		registryLoading = state.registryLoading
		discoverQuery = state.query
		skills = state.skills
		eventTypes = state.eventTypes
		eventSubscriptions = state.eventSubscriptions
		learned = state.learned
		grants = state.grants
		agentChanges = state.agentChanges
		activityFilter = state.filter
		problem = state.problem
		catalog = state.tools.flatMap { server, tools in tools.map { CatalogEntry(id: $0.id, server: server, name: $0.name, title: $0.title, summary: $0.description) } }
		show(place)
		sheet = state.sheet
		// Discover's logos, from a folder outside the repository when there is one (scripts/gallery.sh): `<name>.img`.
		guard let dir = ProcessInfo.processInfo.environment["PLUGBOARD_GALLERY_ICONS"] else { return }
		for entry in registry.values.flatMap(\.entries) where siteIcons[entry.iconKey] == nil {
			guard let data = try? Data(contentsOf: URL(filePath: dir).appending(path: "\(entry.suggestedName).img")) else { continue }
			Task { if let image = await Self.icon(from: data) { siteIcons[entry.iconKey] = image } }
		}
	}
}

extension ActivityStats {
	/// The totals the daemon would give for these runs over the last 24 hours (for fixtures).
	init(runs all: [Execution], now: Date = .now) {
		let since = now.addingTimeInterval(-24 * 3600).timeIntervalSince1970 * 1000
		// Odd times (made-up runs in the future, or not numbers at all) count nowhere.
		let until = now.timeIntervalSince1970 * 1000
		let runs = all.filter { $0.startedAt.isFinite && $0.startedAt >= since && $0.startedAt <= until }
		let calls = runs.flatMap(\.calls)
		var hourly = Array(repeating: 0, count: 24)
		for run in runs { hourly[min(23, Int((run.startedAt - since) / 3_600_000))] += 1 }
		let byTool = Dictionary(grouping: calls, by: \.id)
		var failedHourly = Array(repeating: 0, count: 24)
		for run in runs where !run.ok || run.failedCalls > 0 { failedHourly[min(23, Int((run.startedAt - since) / 3_600_000))] += 1 }
		let average = { (calls: [Execution.Call]) in calls.map(\.ms).filter(\.isFinite).reduce(0, +) / Double(max(1, calls.count)) }
		let slowest = byTool.map { tool, calls in Slowest(tool: tool, avgMs: average(calls), calls: calls.count) }.filter { $0.avgMs.isFinite }.max { $0.avgMs < $1.avgMs }
		let tools = byTool.map { tool, calls in ToolUse(tool: tool, calls: calls.count, failedCalls: calls.filter { !$0.ok }.count, avgMs: average(calls)) }
			.sorted { $0.calls != $1.calls ? $0.calls > $1.calls : $0.tool < $1.tool }
		let agents = Dictionary(grouping: runs, by: \.client).map { Agent(client: $0.key, runs: $0.value.count) }.sorted { $0.runs > $1.runs }
		let failedRuns = runs.filter { !$0.ok }.count
		let failedCalls = calls.filter { !$0.ok }.count
		// Made-up runs have no day before: a steady one, so the comparison shows.
		let previous = Totals(runs: max(1, runs.count * 4 / 5), failedRuns: failedRuns, calls: max(1, calls.count * 6 / 5), failedCalls: max(0, failedCalls / 2))
		self.init(since: since, runs: runs.count, failedRuns: failedRuns, calls: calls.count, failedCalls: failedCalls, agents: agents, slowest: slowest, hourly: hourly, failedHourly: failedHourly, tools: Array(tools.prefix(10)), previous: previous)
	}
}

/// How a server's status reads and looks.
extension Server {
	var statusText: String {
		switch status {
		case "connected": "Connected"
		case "ready": "Ready"
		case "not-loaded": "Loading tools"
		case "needs-auth": "Needs sign-in"
		case "auth-expired": "Sign-in expired"
		case "needs-secret": "Needs a secret"
		case "error": trouble?.title ?? "Error"
		case "disabled": "Off"
		default: "Unknown"
		}
	}

	var statusColor: NSColor {
		switch status {
		case "connected", "ready": .systemGreen
		case "needs-auth", "auth-expired", "needs-secret": .systemOrange
		case "error": .systemRed
		default: .tertiaryLabelColor
		}
	}

	/// One line under the name: the user's note, else what is wrong, else what kind of server it is.
	var subtitle: String {
		if let note, !note.isEmpty { return note }
		if let message, needsUser { return message.prefix(1).uppercased() + message.dropFirst() }
		return kind == "stdio" ? "Local server" : "Remote server"
	}
}
