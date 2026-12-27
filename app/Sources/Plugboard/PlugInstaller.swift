import Foundation

/// Puts the plug command that comes inside the app (Contents/Helpers/plug) where the app, agents, and a
/// terminal look for it. The same steps as `bun run install-local` (daemon/scripts/install.ts).
enum PlugInstaller {
	/// The copy inside this app; nil in a build without one (`swift run`, or `build.sh` without Bun).
	static var bundled: URL? {
		let file = Bundle.main.bundleURL.appending(path: "Contents/Helpers/plug")
		return FileManager.default.isExecutableFile(atPath: file.path(percentEncoded: false)) ? file : nil
	}

	/// The app's version when the service that runs is older: after an update of the app alone, plug is still the old one.
	static func update(from running: String, app: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) -> String? {
		guard let app, running.first?.isNumber == true, app.compare(running, options: .numeric) == .orderedDescending else { return nil }
		return app
	}

	/// Where it goes: the first place `Paths.plug` looks.
	static var target: URL { Paths.home.appending(path: ".local/bin/plug") }

	/// Writes a new file and renames it over the old one. Never onto it: macOS remembers a program's signature
	/// by its file, and would end every later run of one changed in place. An error leaves the old one as it was.
	static func install(_ source: URL, to target: URL = target) throws {
		let files = FileManager.default
		let folder = target.deletingLastPathComponent()
		try files.createDirectory(at: folder, withIntermediateDirectories: true)
		let staging = folder.appending(path: ".plug.\(ProcessInfo.processInfo.processIdentifier).new")
		defer { try? files.removeItem(at: staging) }
		// The bytes, not the file with its marks: the person already allowed the app that carries it.
		try Data(contentsOf: source, options: .mappedIfSafe).write(to: staging)
		try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: staging.path(percentEncoded: false))
		guard rename(staging.path(percentEncoded: false), target.path(percentEncoded: false)) == 0 else {
			throw CocoaError(.fileWriteUnknown, userInfo: [NSLocalizedDescriptionKey: "Couldn’t put plug in \((folder.path(percentEncoded: false) as NSString).abbreviatingWithTildeInPath): \(String(cString: strerror(errno)))."])
		}
	}
}
