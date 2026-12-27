import AppKit
import SwiftUI

/// Development aid: every screen in every state it can be in, from made-up data, as PNGs.
///
///     scripts/gallery.sh <dir> [filter]      e.g. scripts/gallery.sh /tmp/shots discover/
///
/// Each launch walks through its share of them (`PLUGBOARD_GALLERY=<dir>`, `PLUGBOARD_GALLERY_ONLY=<text>`,
/// `PLUGBOARD_GALLERY_PART=<n>/<of>`),
/// off screen, never talking to the daemon. A new state is one more entry in `all`.
@MainActor enum Gallery {
	enum Window { case main, sheet, panel, sidebar }

	/// What a view needs to open in a state it keeps to itself (a sheet's error, an open run).
	struct Hooks {
		var run: String?
		var officialOnly = false
		var adding: String?
		var sheetError: String?
		var addKind: AddServerSheet.Kind?
		var secret = false
		var changingURL = false
		/// What Import finds: nil keeps it looking.
		var candidates: ImportList?
		var importError: String?
	}

	struct State {
		/// "screen/state": the file's name, and what the filter looks at.
		let id: String
		var place: Place
		var window = Window.main
		var size = NSSize(width: 1120, height: 760)
		var sidebarSearch = ""
		var hooks = Hooks()
		/// Changes to the demo data for this state.
		var change: @MainActor (inout Fixtures.Load) -> Void = { _ in }
	}

	nonisolated static let requested = ProcessInfo.processInfo.environment["PLUGBOARD_GALLERY"] != nil
	/// The state on screen; nil outside the gallery.
	private(set) static var hooks: Hooks?

	static func runIfRequested() {
		let environment = ProcessInfo.processInfo.environment
		guard let path = environment["PLUGBOARD_GALLERY"] else { return }
		let only = environment["PLUGBOARD_GALLERY_ONLY"] ?? ""
		let part = (environment["PLUGBOARD_GALLERY_PART"] ?? "0/1").split(separator: "/").compactMap { Int($0) }
		let wanted = all.filter { only.isEmpty || $0.id.contains(only) }.enumerated().filter { $0.offset % max(1, part.last ?? 1) == part.first ?? 0 }.map(\.element)
		Task {
			await walk(into: URL(filePath: path), states: wanted)
			// A sheet still open keeps the app from quitting.
			for window in NSApp.windows { if let sheet = window.attachedSheet { window.endSheet(sheet) } }
			NSApp.terminate(nil)
		}
	}

	private static func walk(into dir: URL, states: [State]) async {
		try? await Task.sleep(for: .seconds(1))
		guard let main = NSApp.windows.first(where: { $0.isVisible && $0.frame.width > 100 && !($0 is NSPanel) }) else { return }
		let store = Store.shared
		let sidebar = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
		sidebar.isReleasedWhenClosed = false
		for state in states {
			for dark in [false, true] {
				NSApp.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
				// Nothing of the state before stays: its views go first.
				hooks = nil
				store.sheet = nil
				ApprovalPanel.shared.hide()
				var blank = Fixtures.Load()
				blank.daemon = .checking
				store.stage(blank, at: Place(page: .overview))
				try? await Task.sleep(for: .milliseconds(120))

				var load = Fixtures.demo()
				state.change(&load)
				hooks = state.hooks
				main.setFrame(NSRect(origin: NSPoint(x: -20_000, y: -20_000), size: state.size), display: true)
				store.stage(load, at: state.place)
				if state.window == .sidebar {
					sidebar.contentViewController = NSHostingController(rootView: Sidebar(search: state.sidebarSearch).environment(store).frame(width: 250, height: 620))
					sidebar.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
					sidebar.orderFront(nil)
				}
				try? await Task.sleep(for: .milliseconds(state.window == .main ? 700 : 1_000))

				let shot: NSWindow? = switch state.window {
				case .main: main
				case .sheet: main.attachedSheet
				case .panel: NSApp.windows.first { $0 is NSPanel && $0.isVisible }
				case .sidebar: sidebar
				}
				let name = state.id.replacingOccurrences(of: "/", with: "--") + (dark ? "@dark" : "") + ".png"
				if let shot {
					Snapshot.capture(shot, to: dir.appending(path: name))
				} else {
					FileHandle.standardError.write(Data("no window for \(state.id)\n".utf8))
				}
			}
		}
	}
}

extension View {
	/// In the gallery, drawn as the front window is (its window never comes to the front).
	@ViewBuilder func galleryActive() -> some View {
		if Gallery.requested { environment(\.controlActiveState, .key) } else { self }
	}
}

// MARK: - The states

extension Gallery {
	private static let now = Date().timeIntervalSince1970 * 1000
	private static let small = NSSize(width: 800, height: 560)
	/// The least the window can be.
	private static let smallest = NSSize(width: 760, height: 480)

	/// Agents found on a new Mac, none connected yet.
	private static let newAgents: [[String: Any]] = [
		["id": "claude-code", "label": "Claude Code", "present": true, "connected": false],
		["id": "codex", "label": "Codex", "present": true, "connected": false],
		["id": "cursor", "label": "Cursor", "present": false, "connected": false],
	]

	private static func server(_ name: String, status: String, tools: Int = 0, message: String? = nil, enabled: Bool = true, secrets: [String]? = nil, command: String? = nil, detail: String? = nil) -> [String: Any] {
		var value = Fixtures.server(name, "https://mcp.\(name).example/mcp", tools: tools, status: status, message: message)
		value["enabled"] = enabled
		if let secrets { value["missingSecrets"] = secrets }
		if let detail { value["health"] = ["state": "error", "detail": detail] }
		if let command { value["command"] = command; value["kind"] = "stdio"; value["url"] = NSNull() }
		return value
	}

	private static func servers(_ list: [[String: Any]]) -> [Server] {
		Fixtures.decode(DaemonStatus.self, ["version": "0.1.0", "servers": list])?.servers ?? []
	}

	/// One server of each kind of trouble, after the healthy ones. Messages as the daemon writes them (daemon/src/upstream).
	private static let troubled: [[String: Any]] = [
		server("notion", status: "auth-expired", tools: 14, message: "the sign-in expired").merging(["note": "Team wiki. Don’t edit pages under Policies."]) { $1 },
		server("stripe", status: "needs-auth", message: "not signed in"),
		server("postgres", status: "needs-secret", message: "missing secret DATABASE_URL", secrets: ["DATABASE_URL"], command: "npx -y @example/postgres-mcp"),
		server("datadog", status: "error", message: "datadog answered HTTP 404 (not found). Its reply is in Plugboard's log, for the user."),
		server("figma", status: "not-loaded", message: "connecting"),
		server("render", status: "disabled", tools: Fixtures.renderTools.count, message: "turned off", enabled: false),
	]

	/// The demo with this one server in trouble, and the tools Plugboard still knows from before (none, for one that never worked).
	private static func only(_ name: String, _ row: [String: Any]? = nil, tools: [Fixtures.DemoTool] = [], then: @escaping @MainActor (inout Fixtures.Load) -> Void = { _ in }) -> @MainActor (inout Fixtures.Load) -> Void {
		{ load in
			load.servers = load.servers.filter { $0.name != name } + servers(row.map { [$0] } ?? troubled.filter { $0["name"] as? String == name })
			load.tools[name] = Fixtures.tools(tools, of: name)
			then(&load)
		}
	}

	private static func candidates(_ rows: [[String: Any]]) -> ImportList? { Fixtures.decode(ImportList.self, ["candidates": rows]) }

	static let all: [State] = [
		// Overview
		State(id: "overview/usual", place: Place(page: .overview)),
		State(id: "overview/first-day", place: Place(page: .overview)) { load in
			load.servers = []; load.runs = []; load.running = []; load.insights = nil; load.agents = []
			load.stats = ActivityStats(runs: [])
			load.agents = Fixtures.decode(Lossy<AgentClient>.self, newAgents)?.items ?? []
		},
		State(id: "overview/setup-no-agent", place: Place(page: .overview)) { load in
			load.runs = []; load.running = []; load.insights = nil; load.stats = ActivityStats(runs: [])
			load.agents = Fixtures.decode(Lossy<AgentClient>.self, newAgents)?.items ?? []
		},
		State(id: "overview/setup-first-run", place: Place(page: .overview)) { load in
			load.servers = load.servers.filter { $0.name != "notion" }
			load.runs = []; load.running = []; load.insights = nil; load.stats = ActivityStats(runs: [])
		},
		State(id: "overview/setup-first-request", place: Place(page: .overview)) { load in
			load.servers = load.servers.filter { $0.name != "notion" }
			load.runs = []; load.insights = nil; load.stats = ActivityStats(runs: [])
			load.waitingQuietly = true
			load.approvals = [Approval.demo]
		},
		State(id: "overview/setup-no-servers", place: Place(page: .overview)) { load in
			load.servers = []; load.running = []; load.insights = nil
		},
		State(id: "overview/quiet-day", place: Place(page: .overview)) { load in
			load.running = []; load.insights = nil; load.stats = ActivityStats(runs: [])
			load.servers = load.servers.filter { $0.name != "notion" }
			load.runs = Fixtures.decode(Lossy<Execution>.self, [["id": "gallery-old", "kind": "call", "client": "codex", "code": "linear__list_issues({})", "ok": true, "calls": [["id": "linear__list_issues", "ok": true, "ms": 540]], "startedAt": now - 3 * 86_400_000, "durationMs": 600] as [String: Any]])?.items ?? []
		},
		State(id: "overview/loading", place: Place(page: .overview)) { $0.stats = nil; $0.loadingStats = true; $0.running = []; $0.insights = nil },
		State(id: "overview/needs-you", place: Place(page: .overview)) { load in
			load.servers += servers(troubled.filter { ["stripe", "postgres"].contains($0["name"] as? String) })
			load.waitingQuietly = true
			load.approvals = [Approval.demo]
		},
		State(id: "overview/question", place: Place(page: .overview)) { load in
			load.waitingQuietly = true
			load.questions = Question.demos.reversed()
			load.servers += servers([server("stripe", status: "connected", tools: 21)])
		},
		State(id: "overview/small-window", place: Place(page: .overview), size: small),

		// Servers
		State(id: "servers/usual", place: Place(page: .servers)),
		State(id: "servers/none", place: Place(page: .servers)) { $0.servers = [] },
		State(id: "servers/every-status", place: Place(page: .servers)) { load in
			load.servers = load.servers.filter { !["notion", "datadog"].contains($0.name) } + servers(troubled)
			load.signingIn = ["stripe"]
		},
		State(id: "servers/small-window", place: Place(page: .servers), size: smallest) { load in
			load.servers = load.servers.filter { !["notion", "datadog"].contains($0.name) } + servers(troubled)
		},

		// One server
		State(id: "server/usual", place: Place(page: .servers, server: "github"), size: NSSize(width: 1120, height: 1000)) { load in
			load.reviews["github"] = Fixtures.decode(ServerReview.self, ["total": Fixtures.githubTools.count, "summary": Fixtures.reviewSummary(Fixtures.githubTools, secrets: 1), "suggestions": [
				["id": "ask:github__list_secret_scanning_alerts", "text": "Ask before list_secret_scanning_alerts runs. It may reveal or change secrets (its name mentions “secret”)."],
			]])
		},
		State(id: "server/skills-and-events", place: Place(page: .servers, server: "github"), size: NSSize(width: 1120, height: 1000)) { load in
			load.skills["github"] = Fixtures.decode(Lossy<SkillInfo>.self, [
				["server": "github", "uri": "skill://review-a-pull-request/SKILL.md", "name": "review-a-pull-request", "description": "How to review a pull request: what to read first, and what to check.", "verified": true, "files": 3, "bytes": 14_200],
				["server": "github", "uri": "skill://cut-a-release/SKILL.md", "name": "cut-a-release", "description": "Tag, write the notes, and publish.", "verified": true, "files": 3, "bytes": 2_100, "problem": "it lists skill://cut-a-release/NOTES.md twice"],
			])?.items ?? []
			load.eventTypes = Fixtures.decode(Lossy<EventTypeInfo>.self, [
				["server": "github", "name": "pull_request.opened", "description": "A pull request was opened.", "delivery": ["poll"]],
				["server": "github", "name": "workflow_run.failed", "description": "A workflow run failed.", "delivery": ["push"]],
				["server": "github", "name": "push", "description": "Commits were pushed.", "delivery": ["webhook"]],
			])?.items ?? []
			load.eventSubscriptions = Fixtures.decode(Lossy<EventSubscriptionInfo>.self, [
				["id": "e1", "server": "github", "name": "pull_request.opened", "arguments": [:] as [String: Any], "enabled": true, "notify": true, "command": false, "createdBy": "user", "status": "following", "lastEventAt": now - 900_000],
				["id": "e2", "server": "github", "name": "workflow_run.failed", "arguments": ["repo": "acme/storefront"], "enabled": true, "notify": false, "command": false, "createdBy": "claude-code", "status": "retrying", "error": "MCP request timed out after 60000ms"],
			])?.items ?? []
		},
		State(id: "server/loading-tools", place: Place(page: .servers, server: "sentry")),
		State(id: "server/tools-failed", place: Place(page: .servers, server: "sentry")) { $0.toolsErrors["sentry"] = "Plugboard didn’t answer in time." },
		State(id: "server/needs-sign-in", place: Place(page: .servers, server: "stripe"), change: only("stripe")),
		State(id: "server/signing-in", place: Place(page: .servers, server: "stripe"), change: only("stripe") { $0.signingIn = ["stripe"] }),
		State(id: "server/sign-in-expired", place: Place(page: .servers, server: "notion"), change: only("notion", tools: Fixtures.notionTools)),
		State(id: "server/needs-secret", place: Place(page: .servers, server: "postgres"), change: only("postgres")),
		State(id: "server/connecting", place: Place(page: .servers, server: "figma"), change: only("figma")),
		State(id: "server/error", place: Place(page: .servers, server: "datadog"), change: only("datadog")),
		State(id: "server/error-command", place: Place(page: .servers, server: "postgres"), change: only("postgres", server(
			"postgres", status: "error", message: "the server exited with code 1 while starting. Its output is in the server's details, for the user.", command: "npx -y @example/postgres-mcp",
			detail: "stderr: Error: connect ECONNREFUSED 127.0.0.1:5432 |     at TCPConnectWrap.afterConnect (node:net:1634:16) | Could not reach the database. Is it running?"
		))),
		State(id: "server/off", place: Place(page: .servers, server: "render"), change: only("render", tools: Fixtures.renderTools)),
		State(id: "server/off-never-loaded", place: Place(page: .servers, server: "render"), change: only("render", server("render", status: "disabled", message: "turned off", enabled: false))),
		State(id: "server/small-window", place: Place(page: .servers, server: "datadog"), size: smallest, change: only("datadog")),
		State(id: "server/secret-sheet", place: Place(page: .servers, server: "postgres"), window: .sheet, hooks: Hooks(secret: true), change: only("postgres")),
		State(id: "server/url-sheet", place: Place(page: .servers, server: "datadog"), window: .sheet, hooks: Hooks(changingURL: true), change: only("datadog", server(
			"datadog", status: "error", message: "MCP server moved to https://mcp.datadoghq.example/v2/mcp (HTTP 308). Plugboard doesn't follow a server to another site with your credentials: change the server's URL to the new address."
		))),

		// Activity
		State(id: "activity/usual", place: Place(page: .activity)),
		State(id: "activity/none", place: Place(page: .activity)) { $0.runs = []; $0.running = []; $0.stats = ActivityStats(runs: []) },
		State(id: "activity/run-open", place: Place(page: .activity), hooks: Hooks(run: "x_demo_checkout")),
		State(id: "activity/run-open-small-window", place: Place(page: .activity), size: small, hooks: Hooks(run: "x_demo_checkout")),
		State(id: "activity/failed-run", place: Place(page: .activity), hooks: Hooks(run: "gallery-failed")) { load in
			if let run = Fixtures.decode(Execution.self, [
				"id": "gallery-failed", "kind": "execute", "client": "codex", "ok": false, "startedAt": now - 45_000, "durationMs": 2_140, "traceId": "gallery-missing",
				"code": "const issues = await tools.linear.list_issues({ team: \"Checkout\", state: \"open\" });\nreturn issues.map((issue) => issue.assignee.name);",
				"error": "TypeError: undefined is not an object (evaluating 'issue.assignee.name') at line 2",
				"calls": [["id": "linear__list_issues", "ok": true, "ms": 812]],
			] as [String: Any]) { load.runs.insert(run, at: 0) }
			load.traceErrors["gallery-missing"] = "This run’s trace was deleted: traces are kept for 14 days."
		},
		State(id: "activity/loading-run", place: Place(page: .activity), hooks: Hooks(run: "x_demo_checkout")) { $0.traces = [:] },
		State(id: "activity/no-match", place: Place(page: .activity)) { $0.filter = ActivityFilter(agent: "cursor", server: "notion", failedOnly: true) },

		// Agents
		State(id: "agents/usual", place: Place(page: .agents)) { load in
			load.agents += Fixtures.decode(Lossy<AgentClient>.self, [
				["id": "devin", "label": "Devin", "present": true, "connected": true, "needsRestart": true],
				["id": "pi", "label": "Pi", "present": false, "connected": false],
			])?.items ?? []
		},
		State(id: "agents/looking", place: Place(page: .agents)) { $0.agents = [] },
		State(id: "agents/failed", place: Place(page: .agents)) { $0.agents = []; $0.agentsError = "The plug command wasn’t found. Reinstall Plugboard." },
		State(id: "agents/connecting", place: Place(page: .agents)) { $0.busyAgents = ["claude-desktop"] },

		// Discover
		State(id: "discover/popular", place: Place(page: .discover)),
		State(id: "discover/popular-small-window", place: Place(page: .discover), size: small),
		State(id: "discover/loading", place: Place(page: .discover)) { $0.registry = [] ; $0.registryMissing = true; $0.registryLoading = [""] },
		State(id: "discover/failed", place: Place(page: .discover)) { $0.registryMissing = true; $0.registryErrors[""] = "Could not read the MCP Registry at https://registry.modelcontextprotocol.io: no answer in 10 s" },
		State(id: "discover/results", place: Place(page: .discover)) { $0.query = "postgres"; $0.searches["postgres"] = Fixtures.registrySearch },
		State(id: "discover/no-results", place: Place(page: .discover)) { $0.query = "quickbooks desktop"; $0.searches["quickbooks desktop"] = [] },
		State(id: "discover/official-only-none", place: Place(page: .discover), hooks: Hooks(officialOnly: true)) { $0.query = "postgres"; $0.searches["postgres"] = Fixtures.registrySearch.filter { !$0.official } },
		State(id: "discover/add", place: Place(page: .discover), window: .sheet, hooks: Hooks(adding: "app.linear/linear")),
		State(id: "discover/add-with-key", place: Place(page: .discover), window: .sheet, hooks: Hooks(adding: "io.github.github/github-mcp-server")),
		State(id: "discover/add-failed", place: Place(page: .discover), window: .sheet, hooks: Hooks(adding: "io.github.github/github-mcp-server", sheetError: "github answered HTTP 401 (not signed in). Check the key.")),

		// Settings
		State(id: "settings/general", place: Place(page: .general)),
		State(id: "settings/approvals", place: Place(page: .approvals)),
		State(id: "settings/approvals-learned", place: Place(page: .approvals)) { load in
			load.learned = Fixtures.decode(Lossy<LearnedRule>.self, [
				["toolId": "linear__create_comment", "server": "linear", "client": "claude-code", "at": now - 3 * 3_600_000],
				["toolId": "github__create_issue", "server": "github", "client": "codex", "at": now - 26 * 3_600_000],
			])?.items ?? []
			load.grants = Fixtures.decode(Lossy<Grant>.self, [["client": "claude-code", "toolId": "github__merge_pull_request", "until": now + 5 * 3_600_000]])?.items ?? []
		},
		State(id: "settings/agent-access", place: Place(page: .access)),
		State(id: "settings/agent-access-loading", place: Place(page: .access)) { $0.agentChanges = nil },

		// Sheets
		State(id: "add-server/url", place: Place(page: .servers), window: .sheet, hooks: Hooks(addKind: .remote)) { $0.sheet = .addServer },
		State(id: "add-server/command", place: Place(page: .servers), window: .sheet, hooks: Hooks(addKind: .local)) { $0.sheet = .addServer },
		State(id: "add-server/json-failed", place: Place(page: .servers), window: .sheet, hooks: Hooks(sheetError: "That isn’t an mcpServers entry: it needs a url or a command.", addKind: .json)) { $0.sheet = .addServer },
		State(id: "import/list", place: Place(page: .servers), window: .sheet, hooks: Hooks(candidates: candidates([
			["name": "playwright", "kind": "stdio", "target": "npx -y @playwright/mcp@latest", "sources": ["Claude Code", "Cursor"], "status": "new"],
			["name": "context7", "kind": "http", "target": "https://mcp.context7.com/mcp", "sources": ["Cursor"], "status": "new", "keys": ["CONTEXT7_API_KEY"]],
			["name": "linear", "kind": "http", "target": "https://mcp.linear.app/mcp", "sources": ["Codex"], "status": "exists", "existingName": "linear"],
			["name": "github", "kind": "stdio", "target": "docker run -i --rm ghcr.io/github/github-mcp-server", "sources": ["Claude Desktop"], "status": "conflict"],
		]))) { $0.sheet = .importServers },
		State(id: "import/nothing", place: Place(page: .servers), window: .sheet, hooks: Hooks(candidates: candidates([]))) { $0.sheet = .importServers },
		State(id: "import/looking", place: Place(page: .servers), window: .sheet) { $0.sheet = .importServers },
		State(id: "import/failed", place: Place(page: .servers), window: .sheet, hooks: Hooks(importError: "Cursor’s settings file isn’t valid JSON: ~/.cursor/mcp.json, line 12.")) { $0.sheet = .importServers },

		// The approval panel
		State(id: "approval/destructive", place: Place(page: .overview), window: .panel) { $0.approvals = [Approval.demo] },
		State(id: "approval/several", place: Place(page: .overview), window: .panel) { load in
			load.approvals = (Fixtures.decode(Lossy<Approval>.self, [[
				"id": "gallery-2", "toolId": "linear__create_issue", "server": "linear", "tool": "create_issue", "title": "Create issue", "client": "codex",
				"why": "linear marks this tool as able to change data.", "reason": "linear__create_issue changes data", "args": "{\n  \"team\": \"Checkout\",\n  \"title\": \"Coupon field overlaps the total on small screens\"\n}",
				"destructive": false, "createdAt": now, "expiresAt": now + 90_000,
			] as [String: Any]])?.items ?? []) + [Approval.demo]
		},
		State(id: "approval/question-form", place: Place(page: .overview), window: .panel) { $0.questions = Array(Question.demos.prefix(1)) },
		State(id: "approval/question-link", place: Place(page: .overview), window: .panel) { $0.questions = Array(Question.demos.suffix(1)) },

		// The window and its sidebar
		State(id: "window/not-running", place: Place(page: .overview)) { $0.daemon = .offline },
		State(id: "window/checking", place: Place(page: .overview)) { $0.daemon = .checking },
		State(id: "window/problem-banner", place: Place(page: .servers)) { $0.problem = Problem(title: "Couldn’t turn off linear", detail: "The daemon didn’t answer in time.", action: Problem.Action(label: "Try Again") {}) },
		State(id: "sidebar/usual", place: Place(page: .overview), window: .sidebar),
		State(id: "sidebar/search", place: Place(page: .overview), window: .sidebar, sidebarSearch: "issue"),
		State(id: "sidebar/search-none", place: Place(page: .overview), window: .sidebar, sidebarSearch: "zzzz"),
	]
}
