import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { readAccessToken } from "../secrets/oauth-store.ts";
import { isRemote, loadSpikeServers, type SpikeServer, spikeDir } from "./servers.ts";

/**
 * M0 spike: for each server, find the protocol era (2026-07-28 "modern" or
 * 2025 "legacy"), whether auth blocks the probe, and what its OAuth metadata
 * supports (dynamic registration, client ID metadata documents).
 *
 * Uses the official SDK client in `auto` negotiation mode as the reference.
 * If a token was saved by `plug spike auth <name>`, it is sent.
 */

interface Exchange {
	mcpMethod: string | null;
	status: number;
	contentType: string | null;
	wwwAuthenticate: string | null;
	bodySnippet?: string;
}

interface OAuthInfo {
	resourceMetadataUrl?: string;
	authorizationServer?: string;
	registration?: boolean;
	clientIdMetadataDocument?: boolean;
	pkceS256?: boolean;
	scopes?: string[];
	error?: string;
}

interface ProbeResult {
	name: string;
	transport: "http" | "stdio";
	authenticated: boolean;
	era?: string;
	protocolVersion?: string;
	server?: string;
	tools?: number;
	error?: string;
	exchanges?: Exchange[];
	oauth?: OAuthInfo;
	ms: number;
}

const CLIENT_INFO = { name: "plugboard-probe", version: "0.0.0" };
const TIMEOUT_MS = 20_000;

function recordingFetch(log: Exchange[]): typeof fetch {
	const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const headers = new Headers(init?.headers);
		const response = await fetch(input, init);
		const exchange: Exchange = {
			mcpMethod: headers.get("mcp-method"),
			status: response.status,
			contentType: response.headers.get("content-type"),
			wwwAuthenticate: response.headers.get("www-authenticate"),
		};
		if (!response.ok) exchange.bodySnippet = (await response.clone().text()).slice(0, 300);
		log.push(exchange);
		return response;
	};
	return wrapped as typeof fetch;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)),
	]);
}

async function fetchJson(url: string): Promise<Record<string, unknown> | undefined> {
	try {
		const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
		if (!response.ok) return undefined;
		return (await response.json()) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

/** RFC 9728 / RFC 8414 discovery, read-only. Never registers a client. */
async function discoverOAuth(serverUrl: string, wwwAuthenticate: string | null): Promise<OAuthInfo> {
	const url = new URL(serverUrl);
	const candidates: string[] = [];
	const fromHeader = wwwAuthenticate?.match(/resource_metadata="([^"]+)"/)?.[1];
	if (fromHeader) candidates.push(fromHeader);
	const path = url.pathname === "/" ? "" : url.pathname;
	candidates.push(`${url.origin}/.well-known/oauth-protected-resource${path}`);
	candidates.push(`${url.origin}/.well-known/oauth-protected-resource`);

	let resourceMetadataUrl: string | undefined;
	let prm: Record<string, unknown> | undefined;
	for (const candidate of candidates) {
		prm = await fetchJson(candidate);
		if (prm) {
			resourceMetadataUrl = candidate;
			break;
		}
	}
	const servers = prm?.authorization_servers;
	const issuer = Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : undefined;
	if (!issuer) return { resourceMetadataUrl, error: prm ? "no authorization_servers" : "no protected resource metadata" };

	const asUrl = new URL(issuer);
	const asPath = asUrl.pathname === "/" ? "" : asUrl.pathname;
	const asCandidates = [
		`${asUrl.origin}/.well-known/oauth-authorization-server${asPath}`,
		`${asUrl.origin}/.well-known/openid-configuration${asPath}`,
		`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
	];
	let meta: Record<string, unknown> | undefined;
	for (const candidate of asCandidates) {
		meta = await fetchJson(candidate);
		if (meta) break;
	}
	if (!meta) return { resourceMetadataUrl, authorizationServer: issuer, error: "no authorization server metadata" };
	const methods = meta.code_challenge_methods_supported;
	return {
		resourceMetadataUrl,
		authorizationServer: issuer,
		registration: typeof meta.registration_endpoint === "string",
		clientIdMetadataDocument: meta.client_id_metadata_document_supported === true,
		pkceS256: Array.isArray(methods) ? methods.includes("S256") : undefined,
		scopes: Array.isArray(prm?.scopes_supported) ? (prm.scopes_supported as string[]) : undefined,
	};
}

async function probeOne(server: SpikeServer): Promise<ProbeResult> {
	const started = performance.now();
	const client = new Client(CLIENT_INFO, {
		capabilities: {},
		versionNegotiation: { mode: "auto", probe: { timeoutMs: 8000 } },
	});
	const result: ProbeResult = {
		name: server.name,
		transport: isRemote(server) ? "http" : "stdio",
		authenticated: false,
		ms: 0,
	};
	const exchanges: Exchange[] = [];
	try {
		if (isRemote(server)) {
			const token = await readAccessToken(server.name);
			result.authenticated = Boolean(token);
			const headers: Record<string, string> = { ...server.headers };
			if (token) headers.authorization = `Bearer ${token}`;
			const transport = new StreamableHTTPClientTransport(new URL(server.url), {
				fetch: recordingFetch(exchanges),
				requestInit: { headers },
			});
			await withTimeout(client.connect(transport), TIMEOUT_MS, "connect");
		} else {
			const transport = new StdioClientTransport({
				command: server.command,
				args: server.args,
				env: { ...process.env, ...server.env } as Record<string, string>,
				stderr: "ignore",
			});
			await withTimeout(client.connect(transport), 60_000, "connect");
		}
		result.era = client.getProtocolEra();
		result.protocolVersion = client.getNegotiatedProtocolVersion();
		const info = client.getServerVersion();
		result.server = info ? `${info.name} ${info.version}` : undefined;
		const tools = await withTimeout(client.listTools(), TIMEOUT_MS, "tools/list");
		result.tools = tools.tools.length;
	} catch (error) {
		result.error = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error);
	} finally {
		await client.close().catch(() => undefined);
	}
	if (isRemote(server)) {
		result.exchanges = exchanges;
		const challenge = exchanges.find((e) => e.status === 401)?.wwwAuthenticate ?? null;
		if (challenge || result.error) result.oauth = await discoverOAuth(server.url, challenge);
	}
	result.ms = Math.round(performance.now() - started);
	return result;
}

function summary(r: ProbeResult): string {
	const era = r.era ? `${r.era} ${r.protocolVersion ?? ""}`.trim() : r.exchanges?.some((e) => e.status === 401) ? "unknown (401)" : "unknown";
	const oauth = r.oauth?.authorizationServer
		? `oauth[dcr:${r.oauth.registration ? "y" : "n"} cimd:${r.oauth.clientIdMetadataDocument ? "y" : "n"} s256:${r.oauth.pkceS256 ? "y" : "n"}]`
		: r.oauth?.error
			? `oauth:${r.oauth.error}`
			: "";
	const tools = r.tools !== undefined ? `${r.tools} tools` : "";
	const err = r.error && r.tools === undefined ? `err: ${r.error.slice(0, 90)}` : "";
	return [r.name.padEnd(17), r.transport.padEnd(5), era.padEnd(22), tools.padEnd(9), oauth, err].filter(Boolean).join("  ");
}

export async function probeSpike(argv: string[]): Promise<number> {
	const only = argv.filter((a) => !a.startsWith("-"));
	const servers = (await loadSpikeServers()).filter((s) => only.length === 0 || only.includes(s.name));
	const results = await Promise.all(servers.map(probeOne));
	for (const r of results) console.log(summary(r));
	const outDir = join(spikeDir(), "out");
	await mkdir(outDir, { recursive: true });
	const outFile = join(outDir, "probe.json");
	await Bun.write(outFile, JSON.stringify(results, null, 2));
	console.log(`\nfull results: ${outFile}`);
	return 0;
}
