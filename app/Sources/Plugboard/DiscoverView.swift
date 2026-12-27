import SwiftUI

/// A server available through Discover (`plug discover --json`).
struct DiscoverEntry: Decodable, Identifiable, Sendable {
	var id: String { registryName }
	let registryName: String
	let suggestedName: String
	let title: String
	let description: String
	let websiteUrl: String?
	/// Empty for a company's own address that isn't in the registry.
	let version: String
	/// A well-known company's own server, on Plugboard's hand-checked list (daemon/src/cli/known-servers.ts).
	let official: Bool
	/// Published from the domain it runs on: says who owns the domain, not that it can be trusted.
	let ownDomain: Bool?
	/// What it is for; only well-known servers have one.
	let category: String?
	/// The company lets in only apps it knows: signing in needs a client id the person makes there.
	let needsOwnApp: Bool?
	/// Where to make that app.
	let appsUrl: String?
	/// Whose directory lists it (Claude, ChatGPT, integrations.sh): a person checked it there.
	let listedBy: [String]?
	/// The page its icon comes from when it has none of its own.
	let iconSite: String?
	let publisher: String
	let icon: String?
	let install: Install
	let added: [String]?

	/// Where its icon is kept in the store: its own icon's address, or the page to take one from.
	var iconKey: String { icon.flatMap { $0.hasPrefix("https") ? $0 : nil } ?? iconSite ?? websiteUrl ?? install.url ?? "" }

	struct Install: Decodable, Sendable {
		let kind: String
		let url: String?
		let transport: String?
		let registryType: String?
		let command: [String]?
		let inputs: [Input]
	}

	struct Input: Decodable, Identifiable, Sendable {
		var id: String { "\(kind):\(name)" }
		let name: String
		let kind: String
		let description: String?
		let required: Bool
		let secret: Bool
		let `default`: String?
	}
}

extension DiscoverEntry {
	/// Some publishers reuse their own name for every stack they publish.
	var displayTitle: String {
		guard !official, publisher.lowercased().hasPrefix(title.lowercased() + "."),
			let slug = registryName.split(separator: "/").last, slug.contains("-") else { return title }
		return slug.replacingOccurrences(of: "-", with: " ").capitalized
	}

	var destination: String { install.url ?? install.command?.joined(separator: " ") ?? "" }
}

struct DiscoverList: Decodable, Sendable {
	let entries: [DiscoverEntry]
	let source: String

	private enum CodingKeys: String, CodingKey { case entries, source }

	/// Entries read one by one, and each registry name once (the registry can list one twice).
	init(from decoder: Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		var seen = Set<String>()
		entries = try container.decode(Lossy<DiscoverEntry>.self, forKey: .entries).items.filter { seen.insert($0.id).inserted }
		source = (try? container.decode(String.self, forKey: .source)) ?? "search"
	}
}

/// A registry list as the app keeps it: when it was read, and with which servers configured.
struct RegistryList: Sendable {
	let entries: [DiscoverEntry]
	let fetched: Date
	let servers: Set<String>
}

/// Browse servers: popular services first, search for anything else, add in a click.
/// Lists come from the store's copy, so a return visit or a repeated search shows at once; while a new
/// search is asked, the last results stay on screen.
struct DiscoverView: View {
	@Environment(Store.self) private var store
	/// The search whose results are on screen.
	@State private var shown: String?
	@State private var adding: DiscoverEntry?
	@State private var details = Gallery.hooks?.details ?? false
	@State private var category = Gallery.hooks?.category ?? ""
	@State private var officialOnly = Gallery.hooks?.officialOnly ?? false

	private static let others = "From others"

	private var manual: some View {
		Button("Add by URL or Command…") { store.sheet = .addServer }
	}

	private var query: String { store.discoverQuery.trimmingCharacters(in: .whitespaces) }

	var body: some View {
		let failure = store.registry[query] == nil ? store.registryErrors[query] : nil
		let key = store.registry[query] != nil ? query : shown ?? query
		let list = failure == nil ? store.registry[key] : nil
		let entries = list?.entries ?? []
		let categories = Set(entries.compactMap(\.category)).sorted()
		let group = key.isEmpty && categories.contains(category) ? category : ""
		let matches = entries.filter { group.isEmpty || $0.category == group }
		let visible = matches.filter { !officialOnly || $0.official }
		ScrollView {
			VStack(spacing: 16) {
				HStack {
					Text(key.isEmpty ? "Popular servers" : "Results for “\(key)”")
						.font(.title2.weight(.semibold)).lineLimit(1)
					if list != nil, store.registryLoading.contains(query) {
						ProgressView().controlSize(.small).accessibilityLabel("Updating servers")
					}
					Spacer()
					if key.isEmpty && !categories.isEmpty {
						Picker("Category", selection: $category) {
							Text("All Categories").tag("")
							ForEach(categories, id: \.self) { Text($0).tag($0) }
						}.labelsHidden().fixedSize()
					}
					if !entries.isEmpty {
						Toggle("Official only", isOn: $officialOnly).toggleStyle(.switch).controlSize(.small)
							.help("Show only services’ own servers checked by Plugboard")
					}
				}
				if let failure {
					VStack(spacing: 12) {
						Image(systemName: "exclamationmark.triangle").font(.largeTitle).foregroundStyle(.orange)
						Text("Couldn’t load servers").font(.title3.bold())
						Text(failure.hasSuffix("no answer in 10 s") ? "The MCP Registry didn’t respond within 10 seconds." : failure)
							.foregroundStyle(.secondary).textSelection(.enabled)
						HStack {
							Button("Try Again") { Task { await store.loadRegistry(query, force: true) } }
								.buttonStyle(.borderedProminent)
							manual
						}
					}.padding(.top, 76)
				} else if list == nil {
					VStack(spacing: 18) {
						ProgressView(query.isEmpty ? "Loading popular servers…" : "Searching for servers…")
						manual
					}.padding(.top, 90)
				} else if visible.isEmpty {
					VStack(spacing: 12) {
						Image(systemName: matches.isEmpty ? "magnifyingglass" : "line.3.horizontal.decrease.circle")
							.font(.largeTitle).foregroundStyle(.secondary)
						if matches.isEmpty {
							Text("No servers found").font(.title3.bold())
							Text("Try a shorter search or add a server you already know.").foregroundStyle(.secondary)
							manual
						} else {
							Text("No official matches").font(.title3.bold())
							Text("Official only hides \(matches.count) \(matches.count == 1 ? "result" : "results").").foregroundStyle(.secondary)
							Button("Show All Publishers") { officialOnly = false }.buttonStyle(.borderedProminent)
						}
					}.padding(.top, 76)
				} else {
					let groups = Dictionary(grouping: visible) { key.isEmpty ? (group.isEmpty ? $0.category ?? "Other" : "") : $0.official ? "Official" : Self.others }
					let order = key.isEmpty ? visible.map { $0.category ?? "Other" } : ["Official", Self.others]
					ForEach(groups.keys.sorted { (order.firstIndex(of: $0) ?? 0) < (order.firstIndex(of: $1) ?? 0) }, id: \.self) { section in
						if !section.isEmpty {
							Text(section).font(.headline).frame(maxWidth: .infinity, alignment: .leading)
							if section == Self.others {
								Text("Anyone can publish these. Plugboard hasn’t checked them.").font(.callout).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.top, -12)
							}
						}
						LazyVGrid(columns: [GridItem(.adaptive(minimum: 285), spacing: 14)], spacing: 14) {
							ForEach(groups[section] ?? []) { entry in
								DiscoverCard(entry: entry) { inspect in
									details = inspect
									adding = entry
								}
							}
						}
					}
					if !key.isEmpty { manual }
				}
			}
			.padding(20)
		}
		.id(key)
		.blurUnderToolbar()
		// The same flat background as every other page, not the window's.
		.background(Color(nsColor: .controlBackgroundColor))
		.navigationTitle("Discover")
		.searchable(text: Bindable(store).discoverQuery, prompt: "Search servers")
		.task(id: query) {
			// A search already asked shows at once; a new one waits for typing to pause.
			if store.registry[query] != nil {
				shown = query
			} else if !query.isEmpty {
				try? await Task.sleep(for: .milliseconds(400))
			}
			guard !Task.isCancelled else { return }
			await store.loadRegistry(query)
			if !Task.isCancelled, store.registry[query] != nil { shown = query }
		}
		.sheet(item: $adding) { entry in DiscoverAddSheet(entry: entry, inspecting: details) }
		.onAppear { if let id = Gallery.hooks?.adding { adding = store.registry[query]?.entries.first { $0.id == id } } }
	}
}

private struct DiscoverCard: View {
	@Environment(Store.self) private var store
	let entry: DiscoverEntry
	let open: (Bool) -> Void

	/// Claude's and ChatGPT's own directories, where somebody looked at it first.
	private var listed: String? {
		let by = (entry.listedBy ?? []).filter { $0 != "integrations.sh" }
		return by.isEmpty ? nil : "in \(by.joined(separator: " and "))’s directory"
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			HStack(alignment: .top, spacing: 12) {
				RegistryIcon(entry: entry, size: 44)
				VStack(alignment: .leading, spacing: 2) {
					Text(entry.displayTitle).font(.headline).lineLimit(1).help(entry.displayTitle)
					HStack(spacing: 4) {
						if entry.official { Image(systemName: "checkmark.seal.fill").foregroundStyle(.blue).help("Official server checked by Plugboard") }
						Text(entry.official ? "Official · \(entry.publisher)" : [entry.publisher, listed].compactMap { $0 }.joined(separator: " · ")).lineLimit(1)
					}
					.font(.caption)
					.foregroundStyle(.secondary)
				}
				Spacer(minLength: 0)
			}
			Text(shortened(entry.description, to: 400))
				.font(.callout)
				.foregroundStyle(.secondary)
				.lineLimit(2, reservesSpace: true)
				.help(shortened(entry.description, to: 1_000))
			HStack(spacing: 6) {
				Button("Details…") { open(true) }.buttonStyle(.link).accessibilityLabel("Details for \(entry.displayTitle)")
				if entry.needsOwnApp == true {
					Chip(text: "Needs client ID", symbol: "key")
				} else if entry.install.inputs.contains(where: { $0.required && $0.secret }) {
					Chip(text: "Needs a key", symbol: "key.fill")
				} else if entry.install.kind != "remote" {
					Chip(text: entry.install.registryType ?? "Local", symbol: "terminal")
				}
				Spacer()
				if let added = entry.added, let first = added.first {
					Menu {
						Button("Open \(store.title(of: first))") {
							store.navigate(to: .servers(first))
						}
						Button("Add Another…") { open(false) }
					} label: {
						Label("Added", systemImage: "checkmark")
					}
					.menuStyle(.borderlessButton)
					.fixedSize()
				} else {
					Button("Add…") { open(false) }.controlSize(.small).accessibilityLabel("Add \(entry.displayTitle)")
				}
			}.frame(height: 22)
		}
		.padding(14)
		.background(.background.secondary, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
		.overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(.separator.opacity(0.5), lineWidth: 0.5))
	}
}

/// The entry's icon (its own, else its website's), or the same monogram as a server's meanwhile.
private struct RegistryIcon: View {
	@Environment(Store.self) private var store
	let entry: DiscoverEntry
	let size: CGFloat

	private var key: String { entry.iconKey }

	var body: some View {
		if let image = store.siteIcons[key] {
			LogoTile(image: image, size: size).iconShape(size)
		} else if let icon = entry.icon, icon.hasPrefix("data:"), let data = dataURI(icon), let image = NSImage(data: data) {
			LogoTile(image: image, size: size).iconShape(size)
		} else {
			ServerIcon(name: entry.title, kind: entry.install.kind == "remote" ? "http" : "stdio", size: size)
				.task(id: key) {
					await store.loadSiteIcon(icon: entry.icon.flatMap { $0.hasPrefix("https") ? $0 : nil }, site: entry.iconSite ?? entry.websiteUrl ?? entry.install.url)
				}
		}
	}

	private func dataURI(_ text: String) -> Data? {
		guard let comma = text.firstIndex(of: ","), text[..<comma].hasSuffix(";base64") else { return nil }
		return Data(base64Encoded: String(text[text.index(after: comma)...]))
	}
}

/// Name it, give it what it requires (keys go to the vault), add it, and sign in if it needs that.
private struct DiscoverAddSheet: View {
	@Environment(Store.self) private var store
	@Environment(\.dismiss) private var dismiss
	let entry: DiscoverEntry
	@State var inspecting: Bool
	@State private var name = ""
	@State private var values: [String: String] = [:]
	@State private var note = ""
	@State private var readOnly = false
	@State private var clientId = ""
	@State private var clientSecret = ""
	@State private var adding = false
	@State private var error: String? = Gallery.hooks?.sheetError

	var body: some View {
		VStack(alignment: .leading, spacing: 16) {
			HStack(spacing: 12) {
				RegistryIcon(entry: entry, size: 44)
				VStack(alignment: .leading, spacing: 2) {
					Text(inspecting ? entry.displayTitle : "Add \(entry.displayTitle)").font(.title3.weight(.semibold)).lineLimit(2)
					Text(entry.official ? "Official server · \(entry.publisher)" : "Published by \(entry.publisher)")
						.foregroundStyle(.secondary)
				}
			}
			ScrollView {
				VStack(alignment: .leading, spacing: 12) {
					if inspecting {
						Text(entry.description).textSelection(.enabled)
						if !entry.official {
							Text(entry.ownDomain == true ? "The publisher controls the server’s domain. Plugboard hasn’t verified this server." : "Plugboard hasn’t verified this server.")
								.foregroundStyle(.secondary)
						}
						if let sources = entry.listedBy, !sources.isEmpty {
							LabeledContent("Listed by", value: sources.joined(separator: ", "))
						}
						if !entry.version.isEmpty { LabeledContent("Version", value: entry.version) }
						ForEach(entry.install.inputs) { input in
							LabeledContent(input.name, value: input.required ? "Required" : "Optional")
						}
						Divider()
					}
					LabeledContent(entry.install.url == nil ? "Runs on this Mac" : "Connects to") {
						Text(verbatim: entry.destination).font(.callout.monospaced()).textSelection(.enabled)
					}
					if entry.needsOwnApp == true { ownApp }
					if !inspecting { fields }
				}
				.frame(maxWidth: .infinity, alignment: .leading).padding(4)
			}
			.scrollBounceBehavior(.basedOnSize)
			.frame(maxHeight: 440)
			.fixedSize(horizontal: false, vertical: true)
			HStack {
				if let website = entry.websiteUrl.flatMap(URL.init(string:)), ["https", "http"].contains(website.scheme) {
					Link("Website", destination: website).font(.callout)
				}
				Spacer()
				Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
				Button(inspecting ? "Continue…" : adding ? "Adding…" : error == nil ? "Add" : "Try Again") {
					if inspecting { inspecting = false } else { Task { await add() } }
				}
					.keyboardShortcut(.defaultAction)
					.buttonStyle(.borderedProminent)
					.disabled(adding || (!inspecting && !ready))
			}
		}
		.padding(20)
		.frame(width: 520)
		.onAppear {
			name = freeName(entry.suggestedName)
			for input in entry.install.inputs { if let value = input.default { values[input.id] = value } }
		}
	}

	/// Where the company sends the browser back to: it has to know this address beforehand.
	private var redirect: String? {
		guard let endpoint = store.endpoint, var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else { return nil }
		parts.path = "/oauth/callback"
		return parts.url?.absoluteString
	}

	/// For a company that lets in only apps it knows: what to do there, then what to bring back.
	@ViewBuilder private var ownApp: some View {
		Text("\(entry.title) lets in only apps it knows, so it needs one of your own:").fixedSize(horizontal: false, vertical: true)
		VStack(alignment: .leading, spacing: 8) {
			HStack(spacing: 6) {
				Text("1.")
				if let page = entry.appsUrl.flatMap(URL.init(string:)), page.scheme == "https" {
					Link("Make an app at \(page.host() ?? entry.title)", destination: page)
				} else {
					Text("Make an app with \(entry.title)")
				}
			}
			if let redirect {
				HStack(spacing: 6) {
					Text("2. Give it this redirect URL:")
					Text(redirect).font(.callout.monospaced()).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
					CopyButton(value: redirect, name: "Redirect URL", iconOnly: true)
				}
			}
			Text("3. Copy its client ID and secret \(inspecting ? "for the next step" : "here")")
		}
		if !inspecting {
			Form {
				TextField("Client ID", text: $clientId)
				SecureField("Client secret", text: $clientSecret, prompt: Text("If it has one"))
			}.formStyle(.columns)
		}
	}

	@ViewBuilder private var fields: some View {
		if store.servers.contains(where: { $0.name == entry.suggestedName }) {
			Text("You already have \(store.title(of: entry.suggestedName)). This adds another one, for a second account or workspace.")
				.font(.callout).foregroundStyle(.secondary)
		}
		Form {
			TextField("Name in Plugboard", text: $name)
			ForEach(entry.install.inputs) { input in
				// "Authorization" is the header's name; what the person has is a token.
				let title = wantsBearer(input) ? "Token" : input.name
				let label = input.required ? title : "\(title) (optional)"
				if input.secret {
					SecureField(label, text: binding(input))
				} else {
					TextField(label, text: binding(input))
				}
				if let hint = hint(input) {
					note(hint)
				}
			}
			Toggle("Read-only", isOn: $readOnly)
			note(readOnlyMeans)
			TextField("Note for agents", text: $note, prompt: Text("Optional"))
		}.formStyle(.columns)
		if entry.install.inputs.contains(where: \.secret) {
			Text("Keys go to Plugboard’s vault.").font(.caption).foregroundStyle(.secondary)
		}
		if let error {
			Label(error.hasSuffix("no answer in 10 s") ? "The MCP Registry timed out. Try adding again." : error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).textSelection(.enabled)
		}
	}

	private func binding(_ input: DiscoverEntry.Input) -> Binding<String> {
		Binding(get: { values[input.id] ?? "" }, set: { values[input.id] = $0 })
	}

	private var ready: Bool {
		name.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil
			&& (entry.needsOwnApp != true || !clientId.trimmingCharacters(in: .whitespaces).isEmpty)
			&& entry.install.inputs.allSatisfy { !$0.required || !(values[$0.id] ?? "").isEmpty }
	}

	private func freeName(_ base: String) -> String {
		guard store.servers.contains(where: { $0.name == base }) else { return base }
		var n = 2
		while store.servers.contains(where: { $0.name == "\(base)-\(n)" }) { n += 1 }
		return "\(base)-\(n)"
	}

	/// A line under a field. A form in columns gives text all the width it asks for, past the sheet's edge: this wraps.
	private func note(_ text: String) -> some View {
		Text(text).font(.callout).foregroundStyle(.secondary).frame(maxWidth: 320, alignment: .leading).fixedSize(horizontal: false, vertical: true)
	}

	private func wantsBearer(_ input: DiscoverEntry.Input) -> Bool {
		input.name.lowercased() == "authorization" && input.description?.localizedCaseInsensitiveContains("bearer") == true
	}

	/// The description, without the format the app takes care of itself.
	private func hint(_ input: DiscoverEntry.Input) -> String? {
		guard let text = input.description else { return nil }
		return input.name.lowercased() == "authorization" ? text.replacing(/\s*Format: Bearer \{[^}]*\}\.?/.ignoresCase(), with: "") : text
	}

	/// A bare token where the server wants "Bearer <token>": the person pastes what the company gave them.
	private func bearer(_ input: DiscoverEntry.Input, _ value: String) -> String {
		let wants = wantsBearer(input)
		let token = value.trimmingCharacters(in: .whitespacesAndNewlines)
		return wants && !token.contains(" ") ? "Bearer \(token)" : value
	}

	private func add() async {
		adding = true
		defer { adding = false }
		var arguments = ["discover", "add", entry.registryName, "--as", name]
		for input in entry.install.inputs {
			guard let value = values[input.id], !value.isEmpty else { continue }
			arguments += [input.kind == "header" ? "--header" : "--env", "\(input.name)=\(bearer(input, value))"]
		}
		if entry.needsOwnApp == true { arguments.append("--no-connect") }
		if readOnly { arguments.append("--read-only") }
		if !note.isEmpty { arguments += ["--note", note] }
		let result = await runPlug(arguments)
		guard result.ok else {
			error = result.message
			return
		}
		if entry.needsOwnApp == true {
			// The secret goes in on stdin, never as an argument other programs can read.
			let id = clientId.trimmingCharacters(in: .whitespacesAndNewlines), secret = clientSecret.trimmingCharacters(in: .whitespacesAndNewlines)
			let saved = await runPlug(["edit", name, "--client-id", id] + (secret.isEmpty ? [] : ["--client-secret", "-"]), input: secret.isEmpty ? nil : secret)
			// It was added; what is missing can be given again on its own.
			if !saved.ok { store.report("Added \(entry.title), but couldn’t save its app", saved.message) }
		}
		await store.update()
		dismiss()
		// Open the new server's page: its safety review is the first thing to see.
		store.navigate(to: .servers(name))
		// A remote that wants OAuth shows up as needing sign-in: start it now.
		if let added = store.servers.first(where: { $0.name == name }), added.canSignIn { await store.signIn(name) }
	}
}
