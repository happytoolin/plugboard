/** M0 spikes. Throwaway code that answers the questions in PLAN.md §15 (M0). */
export async function runSpike(argv: string[]): Promise<number> {
	const [name, ...rest] = argv;
	switch (name) {
		case "codemode": {
			const { codemodeSpike } = await import("./codemode.ts");
			return codemodeSpike();
		}
		case "probe": {
			const { probeSpike } = await import("./probe.ts");
			return probeSpike(rest);
		}
		case "era": {
			const { eraSpike } = await import("./era.ts");
			return eraSpike(rest);
		}
		case "script": {
			const { scriptSpike } = await import("./script.ts");
			return scriptSpike(rest);
		}
		case "env": {
			const { envSpike } = await import("./launchd.ts");
			return envSpike();
		}
		case "launchd": {
			const { launchdSpike } = await import("./launchd.ts");
			return launchdSpike();
		}
		case "launchd-check": {
			const { launchdCheck } = await import("./launchd.ts");
			return launchdCheck();
		}
		case "auth": {
			const { authSpike } = await import("./auth.ts");
			return authSpike(rest);
		}
		case "keychain": {
			const { keychainSpike } = await import("./keychain.ts");
			return keychainSpike();
		}
		default:
			console.error(`Unknown spike: ${name ?? "(none)"}. Try: codemode, probe, keychain`);
			return 2;
	}
}
