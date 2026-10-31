import SwiftUI

/// Add a server by URL, by command, or by pasting a client's JSON entry. Runs `plug add`, which moves
/// pasted keys into the vault and loads the tools; a server that needs OAuth goes straight to sign-in.
struct AddServerSheet: View {
	@Environment(Store.self) private var store
	@Environment(\.dismiss) private var dismiss

	enum Kind: String, CaseIterable, Identifiable {
		case remote = "Remote URL"
		case local = "Local command"
		case json = "Paste JSON"
		var id: Self { self }
	}

	@State private var kind = Kind.remote
	@State private var name: String
	@State private var nameEdited: Bool
	@State private var url: String
	private let notePrompt: String
	@State private var command = ""
	@State private var json = ""
	@State private var signIn = true
	@State private var readOnly = false
	@State private var note = ""
	@State private var adding = false
	@State private var error: String?

	/// Prefilled for "Add Another Account": the same URL under a new name.
	init(prefillURL: String? = nil, prefillName: String? = nil, notePrompt: String? = nil) {
		_url = State(initialValue: prefillURL ?? "")
		_name = State(initialValue: prefillName ?? "")
		_nameEdited = State(initialValue: prefillName != nil)
		self.notePrompt = notePrompt ?? "Optional, e.g. “Production. Be careful.”"
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 16) {
			HStack(spacing: 12) {
				Image(systemName: "plus.circle.fill").font(.system(size: 30)).foregroundStyle(.tint)
				VStack(alignment: .leading) {
					Text("Add an MCP server").font(.title3.weight(.semibold))
					Text("Every connected agent gets its tools through Plugboard.").font(.callout).foregroundStyle(.secondary)
				}
			}
			Picker("", selection: $kind) {
				ForEach(Kind.allCases) { Text($0.rawValue).tag($0) }
			}
			.pickerStyle(.segmented)
			.labelsHidden()

			Form {
				switch kind {
				case .remote:
					TextField("URL", text: $url, prompt: Text("https://mcp.example.com/mcp"))
						.onChange(of: url) { _, value in if !nameEdited { name = suggestedName(value) } }
					TextField("Name", text: nameBinding, prompt: Text("example"))
					Toggle("Sign in with OAuth", isOn: $signIn)
				case .local:
					TextField("Command", text: $command, prompt: Text("npx -y @example/mcp-server"))
						.onChange(of: command) { _, value in if !nameEdited { name = suggestedName(value) } }
					TextField("Name", text: nameBinding, prompt: Text("example"))
				case .json:
					TextField("Name", text: nameBinding, prompt: Text("example"))
					TextEditor(text: $json)
						.font(.system(.callout, design: .monospaced))
						.frame(height: 110)
						.overlay(alignment: .topLeading) {
							if json.isEmpty { Text("{ \"command\": \"npx\", \"args\": [\"-y\", \"…\"] }").font(.system(.callout, design: .monospaced)).foregroundStyle(.tertiary).padding(.top, 1).padding(.leading, 5).allowsHitTesting(false) }
						}
				}
				Toggle("Read-only", isOn: $readOnly)
					.help("Agents may only run the tools the server marks read-only")
				TextField("Note for agents", text: $note, prompt: Text(notePrompt))
			}
			.formStyle(.columns)

			if let error {
				Label(error, systemImage: "exclamationmark.triangle.fill")
					.font(.callout)
					.foregroundStyle(.red)
					.textSelection(.enabled)
			}
			HStack {
				if kind == .json { Text("Keys in the JSON are moved into Plugboard’s vault.").font(.caption).foregroundStyle(.secondary) }
				Spacer()
				Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
				Button(adding ? "Adding…" : "Add Server") { Task { await add() } }
					.keyboardShortcut(.defaultAction)
					.buttonStyle(.borderedProminent)
					.disabled(!canAdd || adding)
			}
		}
		.padding(20)
		.frame(width: 520)
	}

	private var nameBinding: Binding<String> {
		Binding(get: { name }, set: { name = $0; nameEdited = true })
	}

	private var canAdd: Bool {
		guard name.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil else { return false }
		switch kind {
		case .remote: return URL(string: url)?.scheme?.hasPrefix("http") == true
		case .local: return !command.trimmingCharacters(in: .whitespaces).isEmpty
		case .json: return !json.trimmingCharacters(in: .whitespaces).isEmpty
		}
	}

	private func add() async {
		adding = true
		defer { adding = false }
		var flags: [String] = []
		if readOnly { flags.append("--read-only") }
		if !note.isEmpty { flags += ["--note", note] }
		let arguments: [String]
		switch kind {
		case .remote: arguments = [name, url] + (signIn ? ["--auth", "oauth", "--no-connect"] : []) + flags
		case .local: arguments = [name] + flags + ["--"] + splitCommand(command)
		case .json: arguments = [name, "--json", json] + flags
		}
		if let failure = await store.addServer(arguments) {
			error = failure
			return
		}
		dismiss()
		// Open the new server's page: its safety review is the first thing to see.
		store.section = .servers
		store.serverPath = [name]
		if kind == .remote && signIn { await store.signIn(name) }
	}

	/// mcp.linear.app → linear; npx -y @upstash/context7-mcp → context7.
	private func suggestedName(_ text: String) -> String {
		if let host = URL(string: text)?.host() {
			let labels = host.split(separator: ".").map(String.init)
			let meaningful = labels.filter { !["mcp", "api", "www", "com", "app", "io", "dev", "ai", "net", "org"].contains($0) }
			return meaningful.first ?? labels.first ?? ""
		}
		let last = splitCommand(text).last { !$0.hasPrefix("-") } ?? ""
		let base = last.split(separator: "/").last.map(String.init) ?? last
		return base.replacingOccurrences(of: "-mcp", with: "").replacingOccurrences(of: "mcp-", with: "").replacingOccurrences(of: "@", with: "").lowercased()
	}
}

/// Words of a shell command, with "quoted" and 'quoted' parts kept together.
func splitCommand(_ text: String) -> [String] {
	var words: [String] = []
	var current = ""
	var quote: Character?
	for char in text {
		if let open = quote {
			if char == open { quote = nil } else { current.append(char) }
		} else if char == "\"" || char == "'" {
			quote = char
		} else if char.isWhitespace {
			if !current.isEmpty { words.append(current); current = "" }
		} else {
			current.append(char)
		}
	}
	if !current.isEmpty { words.append(current) }
	return words
}

/// Servers already set up in other agents (Claude Code, Cursor, Codex…), to add in one go.
struct ImportSheet: View {
	@Environment(Store.self) private var store
	@Environment(\.dismiss) private var dismiss
	@State private var list: ImportList?
	@State private var loadError: String?
	@State private var selected: Set<String> = []
	@State private var importing = false
	@State private var error: String?

	var body: some View {
		VStack(alignment: .leading, spacing: 14) {
			HStack(spacing: 12) {
				Image(systemName: "square.and.arrow.down.on.square.fill").font(.system(size: 28)).foregroundStyle(.tint)
				VStack(alignment: .leading) {
					Text("Import from your agents").font(.title3.weight(.semibold))
					Text("MCP servers already set up in Claude Code, Cursor, Codex, Claude Desktop, and others. Their keys move into Plugboard’s vault.").font(.callout).foregroundStyle(.secondary)
				}
			}
			Group {
				if let loadError {
					Label(loadError, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
				} else if let list {
					if list.candidates.isEmpty {
						ContentUnavailableView("Nothing to import", systemImage: "tray", description: Text("Your agents have no MCP servers that Plugboard does not already have."))
					} else {
						List(list.candidates) { candidate in
							row(candidate)
						}
						.listStyle(.bordered)
					}
				} else {
					ProgressView("Looking at your agents’ settings…").frame(maxWidth: .infinity)
				}
			}
			.frame(height: 300)
			if let error {
				Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled)
			}
			HStack {
				Spacer()
				Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
				Button(importing ? "Importing…" : "Import \(selected.count) \(selected.count == 1 ? "Server" : "Servers")") {
					Task {
						importing = true
						defer { importing = false }
						if let failure = await store.importServers(selected.sorted()) { error = failure } else { dismiss() }
					}
				}
				.keyboardShortcut(.defaultAction)
				.buttonStyle(.borderedProminent)
				.disabled(selected.isEmpty || importing)
			}
		}
		.padding(20)
		.frame(width: 560)
		.task {
			do {
				let found = try await store.importCandidates()
				list = found
				selected = Set(found.candidates.filter { $0.status == "new" && suggested($0) }.map(\.name))
			} catch {
				loadError = error.localizedDescription
			}
		}
	}

	/// Ticked at first: new servers, except other local hubs (an http server on this Mac, such as
	/// another MCP manager) and helpers that live inside an app bundle and only work in that app.
	private func suggested(_ candidate: ImportCandidate) -> Bool {
		if candidate.kind == "http", let host = URL(string: candidate.target)?.host(), ["localhost", "127.0.0.1", "::1"].contains(host) { return false }
		return !candidate.target.contains(".app/Contents/")
	}

	private func row(_ candidate: ImportCandidate) -> some View {
		let available = candidate.status == "new"
		return HStack(spacing: 10) {
			Toggle("", isOn: Binding(get: { selected.contains(candidate.name) }, set: { if $0 { selected.insert(candidate.name) } else { selected.remove(candidate.name) } }))
				.labelsHidden()
				.disabled(!available)
			ServerIcon(name: candidate.name, kind: candidate.kind, size: 26)
			VStack(alignment: .leading, spacing: 2) {
				Text(candidate.name).fontWeight(.medium)
				Text(candidate.target).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
				Text("From \(candidate.sources.joined(separator: ", "))").font(.caption).foregroundStyle(.secondary)
			}
			Spacer()
			switch candidate.status {
			case "exists": StatusPill(text: candidate.existingName.map { "Added as \($0)" } ?? "Already added", color: .secondary)
			case "conflict": StatusPill(text: "Name taken", color: .orange).help("Plugboard has a different server with this name. Import it from the terminal with: plug import \(candidate.name) --as <new name>")
			default: StatusPill(text: "New", color: .green)
			}
		}
		.padding(.vertical, 2)
		.opacity(available ? 1 : 0.6)
	}
}
