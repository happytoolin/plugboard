// swift-tools-version: 6.0
import PackageDescription

// The Plugboard Mac app: a thin SwiftUI front end for the daemon's control API.
// build.sh wraps the executable in Plugboard.app; `swift test` runs the app's tests.
let package = Package(
	name: "Plugboard",
	platforms: [.macOS(.v15)],
	targets: [
		.executableTarget(name: "Plugboard", path: "Sources/Plugboard"),
		.testTarget(name: "PlugboardTests", dependencies: ["Plugboard"], path: "Tests/PlugboardTests"),
	]
)
