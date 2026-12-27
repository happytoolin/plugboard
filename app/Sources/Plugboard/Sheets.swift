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

	@State private var kind = Gallery.hooks?.addKind ?? .remote
	@State private var name: String
	@State private var nameEdited: Bool
	@State private var url: String
	private let notePrompt: String
	@State private var command = ""
	@State private var variable = ""
	@State private var value = ""
	@State private var json = Gallery.hooks?.json ?? ""
	/// How a remote server knows who is asking.
	enum Access: String, CaseIterable, Identifiable {
		case browser = "Sign in in the browser"
		case token = "Token or API key"
		case none = "Nothing"
		var id: Self { self }
	}

	@State private var access = Gallery.hooks?.access ?? .browser
	@State private var header = "Authorization"
	@State private var token = ""
	private var signIn: Bool { access == .browser }
	@State private var readOnly = false
	@State private var note = ""
	@State private var adding = false
	@State private var error: String? = Gallery.hooks?.sheetError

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
				}
			}
			Picker("Connection method", selection: $kind) {
				ForEach(Kind.allCases) { Text($0.rawValue).tag($0) }
			}
			.pickerStyle(.segmented)
			.labelsHidden()
			.frame(maxWidth: .infinity)
			.onChange(of: kind) { error = nil }

			Form {
				switch kind {
				case .remote:
					TextField("URL", text: $url, prompt: Text(verbatim: "https://mcp.example.com/mcp"))
						.onChange(of: url) { _, value in if !nameEdited { name = suggestedName(value) } }
					TextField("Name", text: nameBinding, prompt: Text("Required"))
					Picker("It needs", selection: $access) { ForEach(Access.allCases) { Text($0.rawValue).tag($0) } }
					if access == .token {
						TextField("Header", text: $header, prompt: Text("Authorization"))
						SecureField("Token", text: $token, prompt: Text("Kept encrypted in Plugboard’s vault"))
					}
				case .local:
					TextField("Command", text: $command, prompt: Text("npx -y @example/mcp-server"))
						.onChange(of: command) { _, value in if !nameEdited { name = suggestedName(value) } }
					Text("It runs on this Mac with your own permissions. Add only commands you trust.").font(.caption).foregroundStyle(.secondary)
					TextField("Name", text: nameBinding, prompt: Text("Required"))
					LabeledContent("Environment") {
						HStack {
							TextField("Variable", text: $variable, prompt: Text("KEY")).labelsHidden()
							SecureField("Value", text: $value, prompt: Text("Value")).labelsHidden()
						}
					}
					Text("Optional. Keys are kept encrypted in Plugboard’s vault.")
						.font(.caption).foregroundStyle(.secondary)
				case .json:
					TextField("Name", text: nameBinding, prompt: Text("Required"))
					LabeledContent("Server JSON") {
						TextEditor(text: $json)
							.onChange(of: json) { _, text in if !nameEdited, let found = nameInJSON(text) { name = found } }
							.font(.system(.callout, design: .monospaced))
							.frame(height: 82)
							.accessibilityLabel("Server JSON")
							.overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(.separator))
							.overlay(alignment: .topLeading) {
								if json.isEmpty { Text("{ \"command\": \"npx\", \"args\": [\"-y\", \"…\"] }").font(.system(.callout, design: .monospaced)).foregroundStyle(.secondary).padding(.top, 5).padding(.leading, 5).allowsHitTesting(false) }
							}
					}
					if let error {
						Text(error.contains("mcpServers entry") ? "Include a “url” or “command” in the server JSON." : error)
							.font(.callout).foregroundStyle(.red).textSelection(.enabled)
					}
				}
				Toggle("Read-only", isOn: $readOnly)
				Text(readOnlyMeans)
					.font(.caption).foregroundStyle(.secondary)
				TextField("Note for agents", text: $note, prompt: Text(notePrompt))
			}
			.formStyle(.columns)

			if let error, kind != .json {
				Label(error, systemImage: "exclamationmark.triangle.fill")
					.font(.callout)
					.foregroundStyle(.red)
					.textSelection(.enabled)
			}
			HStack {
				if kind == .json { Text("Keys in it are kept encrypted in Plugboard’s vault.").font(.caption).foregroundStyle(.secondary) }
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
		case .remote: return validServerURL(url) && (access != .token || (!token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && header.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil))
		case .local: return !splitCommand(command).isEmpty && validEnvironment(variable, value)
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
		var input: String?
		switch kind {
		case .remote where access == .token:
			// The secret is named after the server: never over one that another server of that name uses.
			guard !store.servers.contains(where: { $0.name == name }) else {
				error = "There is already a server named \(name)."
				return
			}
			let vaulted = VaultedToken(server: name, header: header, token: token)
			// Into the vault by name: plug finds keys by how their headers are called, and this one can be called anything.
			let saved = await runPlug(["secret", "set", vaulted.secret], input: vaulted.value)
			guard saved.ok, let entry = try? JSONSerialization.data(withJSONObject: ["url": url, "headers": [header: vaulted.reference]]) else {
				error = saved.ok ? "Couldn’t prepare the server." : saved.message
				return
			}
			input = String(decoding: entry, as: UTF8.self)
			arguments = [name, "--json", "-"] + flags
		case .remote: arguments = [name, url] + (signIn ? ["--auth", "oauth", "--no-connect"] : []) + flags
		case .local:
			let words = splitCommand(command)
			guard let executable = words.first else { return }
			if variable.isEmpty {
				arguments = [name] + flags + ["--"] + words
			} else {
				// Keep credentials out of the process list. The CLI also vaults keys in JSON.
				let entry: [String: Any] = ["command": executable, "args": Array(words.dropFirst()), "env": [variable: value]]
				guard let data = try? JSONSerialization.data(withJSONObject: entry) else {
					error = "Couldn’t prepare the command."
					return
				}
				input = String(decoding: data, as: UTF8.self)
				arguments = [name, "--json", "-"] + flags
			}
		case .json:
			input = json
			arguments = [name, "--json", "-"] + flags
		}
		if let failure = await store.addServer(arguments, input: input) {
			error = failure
			return
		}
		dismiss()
		// Open the new server's page: its safety review is the first thing to see.
		store.navigate(to: .servers(name))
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

/// A token as the vault keeps it, and as the settings file refers to it.
struct VaultedToken: Equatable {
	let secret: String
	let value: String
	let reference: String

	init(server: String, header: String, token: String) {
		let clean = token.trimmingCharacters(in: .whitespacesAndNewlines)
		secret = server.lowercased().replacing(/[^a-z0-9_-]+/, with: "-") + "-token"
		// "Authorization: Bearer <token>" is what servers mean by a token; the scheme isn't secret.
		let scheme = header.lowercased() == "authorization" ? clean.firstMatch(of: /^(Bearer|Basic|Token)\s+/.ignoresCase()) : nil
		value = scheme.map { String(clean[$0.range.upperBound...]) } ?? clean
		let prefix = header.lowercased() == "authorization" ? "\(scheme.map { String($0.output.1) } ?? "Bearer") " : ""
		reference = "\(prefix)${secret:\(secret)}"
	}
}

/// The server's name in a pasted `{"mcpServers": {"linear": {…}}}`, or `{"linear": {…}}`, when there is just one.
func nameInJSON(_ text: String) -> String? {
	guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return nil }
	let servers = (object["mcpServers"] ?? object["servers"]) as? [String: Any] ?? object
	guard servers.count == 1, let (name, entry) = servers.first, entry is [String: Any], name.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil else { return nil }
	return name
}

/// The settings file a warning is about ("Could not read ~/.cursor/mcp.json; skipped"), when it is there to show.
func fileNamed(in warning: String) -> URL? {
	guard let match = warning.firstMatch(of: /(~|\/)[^;:"“”]*\.(json|jsonc|toml|yaml|yml)/) else { return nil }
	let path = (String(match.output.0) as NSString).expandingTildeInPath
	return Gallery.requested || FileManager.default.fileExists(atPath: path) ? URL(filePath: path) : nil
}

func validServerURL(_ text: String) -> Bool {
	guard let url = URL(string: text), let scheme = url.scheme?.lowercased(), let host = url.host(), !host.isEmpty else { return false }
	return ["http", "https"].contains(scheme)
}

func validEnvironment(_ key: String, _ value: String) -> Bool {
	if key.isEmpty { return value.isEmpty }
	return key.range(of: "^[A-Za-z_][A-Za-z0-9_]*$", options: .regularExpression) != nil && !value.isEmpty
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
	@State private var aliases: [String: String] = [:]
	@State private var scan = 0
	@State private var error: String?

	var body: some View {
		VStack(alignment: .leading, spacing: 14) {
			HStack(spacing: 12) {
				Image(systemName: "square.and.arrow.down.on.square.fill").font(.system(size: 28)).foregroundStyle(.tint)
				VStack(alignment: .leading) {
					Text("Import from your agents").font(.title3.weight(.semibold))
					Text("From Claude Code, Cursor, Codex, and others. Keys go to the vault.").font(.callout).foregroundStyle(.secondary)
				}
			}
			VStack(spacing: 10) {
				if let loadError {
					Image(systemName: "exclamationmark.triangle").font(.largeTitle).foregroundStyle(.orange)
					Text("Couldn’t scan agent settings").font(.headline)
					Text(settingsMistake(loadError) ?? loadError).foregroundStyle(.secondary).multilineTextAlignment(.center).textSelection(.enabled).frame(maxWidth: 420)
					HStack {
						if settingsMistake(loadError) != nil { Button("Open Settings File") { NSWorkspace.shared.open(Paths.config) } }
						Button("Try Again") { scan += 1 }.keyboardShortcut(.defaultAction)
					}
				} else if let list {
					if let warnings = list.warnings, !warnings.isEmpty {
						HStack {
							ScrollView {
								VStack(alignment: .leading) {
									ForEach(warnings.indices, id: \.self) { index in
										HStack {
											Label { Text(warnings[index]).textSelection(.enabled) } icon: {
												Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
											}
											if let file = fileNamed(in: warnings[index]) {
												Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([file]) }.buttonStyle(.link)
											}
										}
									}
								}.frame(maxWidth: .infinity, alignment: .leading)
							}.frame(maxHeight: 56).fixedSize(horizontal: false, vertical: true)
							Button("Rescan") { scan += 1 }
						}
					}
					if list.candidates.isEmpty {
						Image(systemName: "tray").font(.largeTitle).foregroundStyle(.secondary)
						Text("No new servers found").font(.headline)
						Text("Plugboard looked in Claude Code, Cursor, Codex, and your other agents. Every MCP server they have is already here.")
							.font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 380)
					} else {
						List(list.candidates) { candidate in
							row(candidate).alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
						}.listStyle(.bordered)
					}
				} else {
					ProgressView("Scanning agent settings…")
				}
			}
			.frame(maxWidth: .infinity)
			.frame(height: list?.candidates.isEmpty == false ? 275 : 150)
			.disabled(importing)
			if let error {
				HStack {
					Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled).lineLimit(3).help(error)
					Button("Rescan") { scan += 1 }.disabled(importing)
				}
			} else if !validNames {
				Text("Choose a unique name using letters, numbers, dots, underscores or hyphens.").font(.callout).foregroundStyle(.red)
			}
			HStack {
				Spacer()
				if let list, !list.candidates.contains(where: { ["new", "conflict"].contains($0.status) }) {
					Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
				} else {
					Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).disabled(importing)
					if list != nil {
						Button(importing ? "Importing…" : selected.isEmpty ? "Import" : "Import \(selected.count) \(selected.count == 1 ? "Server" : "Servers")") {
							Task { await importSelection() }
						}
						.keyboardShortcut(.defaultAction)
						.buttonStyle(.borderedProminent)
						.disabled(selected.isEmpty || importing || !validNames)
					}
				}
			}
		}
		.padding(20)
		.frame(width: 560)
		.task(id: scan) {
			loadError = nil
			list = nil
			error = nil
			aliases = [:]
			selected = []
			do {
				let found = try await store.importCandidates()
				list = found
				selected = Set(found.candidates.filter { $0.status == "new" && suggested($0) }.map(\.name))
				if let conflict = Gallery.hooks?.renaming {
					aliases[conflict] = conflict + "-2"
					selected.insert(conflict)
				}
			} catch {
				loadError = error.localizedDescription
			}
		}
	}

	private var validNames: Bool {
		validImportNames(selected, aliases: aliases, taken: Set(store.servers.map(\.name)))
	}

	/// The CLI accepts --as for one server at a time. Keep completed imports out of a retry.
	private func importSelection() async {
		importing = true
		defer { importing = false }
		error = nil
		let batch = selected.filter { aliases[$0] == nil }
		if !batch.isEmpty {
			if let failure = await store.importServers(batch.sorted()) { error = failure; return }
			selected.subtract(batch)
		}
		for name in selected.sorted() {
			guard let alias = aliases[name] else { continue }
			if let failure = await store.importServers([name, "--as", alias]) { error = failure; return }
			selected.remove(name)
		}
		dismiss()
	}

	/// Ticked at first: new servers, except other local hubs (an http server on this Mac, such as
	/// another MCP manager) and helpers that live inside an app bundle and only work in that app.
	private func suggested(_ candidate: ImportCandidate) -> Bool {
		if candidate.kind == "http", let host = URL(string: candidate.target)?.host(), ["localhost", "127.0.0.1", "::1"].contains(host) { return false }
		return !candidate.target.contains(".app/Contents/")
	}

	private func row(_ candidate: ImportCandidate) -> some View {
		let available = candidate.status == "new" || aliases[candidate.name] != nil
		return HStack(spacing: 10) {
			Toggle("", isOn: Binding(get: { selected.contains(candidate.name) }, set: { if $0 { selected.insert(candidate.name) } else { selected.remove(candidate.name) } }))
				.labelsHidden()
				.accessibilityLabel("Import \(candidate.name)")
				.disabled(!available)
			ServerIcon(name: candidate.name, kind: candidate.kind, size: 26)
			VStack(alignment: .leading, spacing: 2) {
				if aliases[candidate.name] != nil {
					TextField("Import as", text: Binding(get: { aliases[candidate.name] ?? "" }, set: { aliases[candidate.name] = $0 }))
						.textFieldStyle(.roundedBorder)
						.accessibilityLabel("Import \(candidate.name) as")
				} else {
					Text(candidate.title ?? candidate.name).fontWeight(.medium).help(candidate.name)
				}
				Text(candidate.target).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle).help(candidate.target)
				Text("From \(candidate.sources.joined(separator: ", "))").font(.caption).foregroundStyle(.secondary)
			}
			Spacer()
			switch candidate.status {
			case "exists": StatusPill(text: candidate.existingName.map { "Added as \(store.title(of: $0))" } ?? "Already added", color: .secondary)
			case "conflict":
				if aliases[candidate.name] != nil {
					Button("Undo") {
						aliases[candidate.name] = nil
						selected.remove(candidate.name)
					}.buttonStyle(.link)
				} else {
					Text("Name taken").font(.caption).foregroundStyle(.secondary)
					Button("Rename…") {
						aliases[candidate.name] = candidate.name + "-2"
						selected.insert(candidate.name)
					}.buttonStyle(.link)
				}
			case "hub": Text("Grouped servers").foregroundStyle(.secondary)
			default: StatusPill(text: "New", color: .green)
			}
		}
		.padding(.vertical, 2)
		.buttonStyle(.borderless)
	}
}


func validImportNames(_ selected: Set<String>, aliases: [String: String], taken: Set<String>) -> Bool {
	let names = selected.map { aliases[$0] ?? $0 }
	return !selected.contains(where: { $0.hasPrefix("-") }) && Set(names).count == names.count && names.allSatisfy { name in
		name.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil
			&& !taken.contains(name)
	}
}
