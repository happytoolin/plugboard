// M0 spike: can an ad-hoc signed app register its bundled `plug` binary as a
// LaunchAgent through SMAppService?  Usage: PlugboardSpike register|status|unregister
import Foundation
import ServiceManagement

let service = SMAppService.agent(plistName: "dev.plugboard.spike-sm.plist")

func describe(_ status: SMAppService.Status) -> String {
	switch status {
	case .notRegistered: return "notRegistered"
	case .enabled: return "enabled"
	case .requiresApproval: return "requiresApproval"
	case .notFound: return "notFound"
	@unknown default: return "unknown(\(status.rawValue))"
	}
}

let command = CommandLine.arguments.dropFirst().first ?? "status"
do {
	switch command {
	case "register": try service.register()
	case "unregister": try service.unregister()
	default: break
	}
	print("{\"command\":\"\(command)\",\"status\":\"\(describe(service.status))\"}")
} catch {
	print("{\"command\":\"\(command)\",\"status\":\"\(describe(service.status))\",\"error\":\"\(error.localizedDescription)\"}")
	exit(1)
}
