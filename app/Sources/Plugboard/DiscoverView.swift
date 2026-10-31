import SwiftUI

/// A server in the official MCP Registry (`plug discover --json`).
struct DiscoverEntry: Decodable, Identifiable, Sendable {
	var id: String { registryName }
	let registryName: String
	let suggestedName: String
	let title: String
	let description: String
	let websiteUrl: String?
	let version: String
	/// Published by the service itself (its own domain), not a proxy or a community wrapper.
	let official: Bool
	let publisher: String
	let icon: String?
	let install: Install
	let added: [String]?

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

struct DiscoverList: Decodable, Sendable {
	let entries: [DiscoverEntry]
	let source: String
}

/// Browse the official MCP Registry: popular services first, search for anything else, add in a click.
struct DiscoverView: View {
	@Environment(Store.self) private var store
	@State private var query = ""
	@State private var entries: [DiscoverEntry] = []
	@State private var loading = false
	@State private var error: String?
	@State private var adding: DiscoverEntry?
	@State private var officialOnly = false

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: 16) {
				HStack {
					VStack(alignment: .leading, spacing: 2) {
						Text(query.isEmpty ? "Popular servers" : "Results for “\(query)”").font(.title2.weight(.semibold))
						Text("From the official MCP Registry. A seal means the service published it from its own domain.")
							.font(.callout)
							.foregroundStyle(.secondary)
					}
					Spacer()
					Toggle("Official only", isOn: $officialOnly).toggleStyle(.switch).controlSize(.small)
				}
				if let error {
					Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
				}
				if loading && entries.isEmpty {
					ProgressView("Asking the registry…").frame(maxWidth: .infinity).padding(.top, 40)
				}
				LazyVGrid(columns: [GridItem(.adaptive(minimum: 240), spacing: 14)], spacing: 14) {
					ForEach(entries.filter { !officialOnly || $0.official }) { entry in
						DiscoverCard(entry: entry) { adding = entry }
					}
				}
			}
			.padding(20)
		}
		.navigationTitle("Discover")
		.searchable(text: $query, prompt: "Search the MCP Registry")
		.task(id: query) {
			// Wait for typing to pause before asking the registry.
			if !query.isEmpty { try? await Task.sleep(for: .milliseconds(400)) }
			guard !Task.isCancelled else { return }
			await load()
		}
		.sheet(item: $adding) { entry in DiscoverAddSheet(entry: entry) }
	}

	private func load() async {
		loading = true
		defer { loading = false }
		do {
			let list = try await plugJSON(["discover"] + (query.isEmpty ? [] : [query]), as: DiscoverList.self)
			entries = list.entries
			error = nil
		} catch {
			self.error = error.localizedDescription
		}
	}
}

private struct DiscoverCard: View {
	@Environment(Store.self) private var store
	let entry: DiscoverEntry
	let add: () -> Void

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			HStack(alignment: .top, spacing: 12) {
				RegistryIcon(entry: entry, size: 44)
				VStack(alignment: .leading, spacing: 2) {
					Text(entry.title).font(.headline).lineLimit(1).help(entry.title)
					HStack(spacing: 4) {
						if entry.official { Image(systemName: "checkmark.seal.fill").foregroundStyle(.blue) }
						Text(entry.publisher).lineLimit(1)
					}
					.font(.caption)
					.foregroundStyle(.secondary)
				}
				Spacer(minLength: 0)
			}
			Text(entry.description)
				.font(.callout)
				.foregroundStyle(.secondary)
				.lineLimit(3, reservesSpace: true)
				.help(entry.description)
			HStack(spacing: 6) {
				Chip(text: entry.install.kind == "remote" ? "Remote" : (entry.install.registryType ?? "Local"), symbol: entry.install.kind == "remote" ? "globe" : "shippingbox")
				if entry.install.inputs.contains(where: { $0.required && $0.secret }) { Chip(text: "Needs a key", symbol: "key.fill") }
				Spacer()
				if let added = entry.added, let first = added.first {
					Menu {
						Button("Open \(first)") {
							store.section = .servers
							store.serverPath = [first]
						}
						Button("Add Another…", action: add)
					} label: {
						Label("Added", systemImage: "checkmark")
					}
					.menuStyle(.borderlessButton)
					.fixedSize()
				} else {
					Button("Add", action: add).buttonStyle(.borderedProminent).controlSize(.small)
				}
			}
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

	private var key: String { entry.icon.flatMap { $0.hasPrefix("https") ? $0 : nil } ?? entry.websiteUrl ?? entry.install.url ?? "" }

	var body: some View {
		if let image = store.siteIcons[key] {
			Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit).padding(size * 0.12).frame(width: size, height: size).background(.white)
				.frame(width: size, height: size)
				.clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
		} else if let icon = entry.icon, icon.hasPrefix("data:"), let data = dataURI(icon), let image = NSImage(data: data) {
			Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).padding(size * 0.12).frame(width: size, height: size).background(.white)
				.frame(width: size, height: size)
				.clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
		} else {
			ServerIcon(name: entry.title, kind: entry.install.kind == "remote" ? "http" : "stdio", size: size)
				.task(id: key) {
					await store.loadSiteIcon(icon: entry.icon.flatMap { $0.hasPrefix("https") ? $0 : nil }, site: entry.websiteUrl ?? entry.install.url)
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
	@State private var name = ""
	@State private var values: [String: String] = [:]
	@State private var note = ""
	@State private var readOnly = false
	@State private var adding = false
	@State private var error: String?

	var body: some View {
		VStack(alignment: .leading, spacing: 16) {
			HStack(spacing: 12) {
				RegistryIcon(entry: entry, size: 44)
				VStack(alignment: .leading, spacing: 2) {
					Text("Add \(entry.title)").font(.title3.weight(.semibold))
					HStack(spacing: 4) {
						if entry.official { Image(systemName: "checkmark.seal.fill").foregroundStyle(.blue) }
						Text("\(entry.publisher) · \(entry.registryName) \(entry.version)")
					}
					.font(.caption)
					.foregroundStyle(.secondary)
				}
			}
			Form {
				TextField("Name in Plugboard", text: $name)
				LabeledContent("Connects to") {
					Text(entry.install.url ?? entry.install.command?.joined(separator: " ") ?? "").font(.callout.monospaced()).lineLimit(1).truncationMode(.middle)
				}
				ForEach(entry.install.inputs) { input in
					Group {
						if input.secret {
							SecureField(label(input), text: binding(input), prompt: Text(input.description ?? ""))
						} else {
							TextField(label(input), text: binding(input), prompt: Text(input.description ?? input.default ?? ""))
						}
					}
					.help(input.description ?? "")
				}
				Toggle("Read-only", isOn: $readOnly)
				TextField("Note for agents", text: $note, prompt: Text("Optional"))
			}
			.formStyle(.columns)
			if entry.install.inputs.contains(where: \.secret) {
				Text("Keys are saved in Plugboard’s vault, never in the config file.").font(.caption).foregroundStyle(.secondary)
			}
			if let error {
				Label(error, systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(.red).textSelection(.enabled)
			}
			HStack {
				if let website = entry.websiteUrl.flatMap(URL.init(string:)) {
					Link("Website", destination: website).font(.callout)
				}
				Spacer()
				Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
				Button(adding ? "Adding…" : "Add") { Task { await add() } }
					.keyboardShortcut(.defaultAction)
					.buttonStyle(.borderedProminent)
					.disabled(adding || !ready)
			}
		}
		.padding(20)
		.frame(width: 520)
		.onAppear {
			name = freeName(entry.suggestedName)
			for input in entry.install.inputs { if let value = input.default { values[input.id] = value } }
		}
	}

	private func label(_ input: DiscoverEntry.Input) -> String { input.required ? input.name : "\(input.name) (optional)" }

	private func binding(_ input: DiscoverEntry.Input) -> Binding<String> {
		Binding(get: { values[input.id] ?? "" }, set: { values[input.id] = $0 })
	}

	private var ready: Bool {
		name.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil
			&& entry.install.inputs.allSatisfy { !$0.required || !(values[$0.id] ?? "").isEmpty }
	}

	private func freeName(_ base: String) -> String {
		guard store.servers.contains(where: { $0.name == base }) else { return base }
		var n = 2
		while store.servers.contains(where: { $0.name == "\(base)-\(n)" }) { n += 1 }
		return "\(base)-\(n)"
	}

	private func add() async {
		adding = true
		defer { adding = false }
		var arguments = ["discover", "add", entry.registryName, "--as", name]
		for input in entry.install.inputs {
			guard let value = values[input.id], !value.isEmpty else { continue }
			arguments += [input.kind == "header" ? "--header" : "--env", "\(input.name)=\(value)"]
		}
		if readOnly { arguments.append("--read-only") }
		if !note.isEmpty { arguments += ["--note", note] }
		let result = await runPlug(arguments)
		guard result.ok else {
			error = result.message
			return
		}
		await store.update()
		dismiss()
		// Open the new server's page: its safety review is the first thing to see.
		store.section = .servers
		store.serverPath = [name]
		// A remote that wants OAuth shows up as needing sign-in: start it now.
		if let added = store.servers.first(where: { $0.name == name }), added.canSignIn { await store.signIn(name) }
	}
}
