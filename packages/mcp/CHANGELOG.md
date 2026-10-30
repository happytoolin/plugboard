# Changelog

## Plugboard fork 0.1.0 (unreleased)

Forked from upstream 1.4.0 plus the unreleased fixes below (pi-mono commit `318d9ad`). See `NOTICE.md`.

### Added: MCP protocol 2026-07-28, dual-era

- `negotiation` option on `McpClient`:
  - `"legacy"` (default): the upstream behavior, the 2025 `initialize` handshake only.
  - `"auto"`: probe with `server/discover` and fall back to `initialize`.
  - `{ modern: version }`: a version known to work, with no fallback.
  - The probe is classified by `classifyProbe()` (`src/negotiation.ts`):
    - A `DiscoverResult` means modern.
    - `-32022` triggers one retry with a version from its `supported` list.
    - Any other error, or an HTTP 4xx without a `-32022` body, means legacy.
    - A timeout means legacy on stdio and an outage on HTTP.
    - 401, 403, 408, 429 and 5xx are errors.
  - `probeTimeoutMs`: default 30 s.
  - A stdio server that exits on the probe surfaces `McpProbeClosedError`. Respawn it and connect with `"legacy"`.
- **Modern requests:**
  - Each one carries the `_meta` envelope (`io.modelcontextprotocol/protocolVersion`, `clientInfo`, `clientCapabilities`).
  - `client.era`, `client.discoverResult`, and `connect()` returns `McpConnectResult` (with `era`; `serverInfo` is optional).
- OAuth sign-in asks for `offline_access` when the authorization server lists it in `scopes_supported` and the client's `grant_types` include `refresh_token` (SEP-2207), through the new `withOfflineAccess()`. OpenID Connect servers such as Vercel's issue no refresh token without it, so the connection ended with the first access token. Refresh requests still send no scope (RFC 6749 §6).
- `Implementation` has the optional `icons` and `websiteUrl` of MCP 2025-11-25, and the `Icon` type is exported. Servers' values were already passed through; now they are typed.
- `McpRequestOptions.meta`: extra `_meta` entries for one request, in both eras. Plugboard uses it for OpenTelemetry `traceparent`, `tracestate`, and `baggage` (SEP-414).
- **Streamable HTTP in the modern era:**
  - Headers: `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, plus `Mcp-Param-*` for `x-mcp-header` tool parameters. Values use the `=?base64?…?=` encoding when needed.
  - Tools with invalid `x-mcp-header` annotations are left out of `listTools()`, and `onWarning` reports them.
  - On `-32020` (header mismatch), `callTool` re-lists tools and retries once.
  - No session, GET stream, `Last-Event-ID` resumption, or `notifications/cancelled`: closing the response stream cancels the request.
  - Protocol errors in 4xx JSON-RPC bodies are delivered as `McpError`.
- **Multi round-trip requests (MRTR)** for `tools/call` and `resources/read`:
  - The client fulfils `inputRequests` one at a time: elicitation through `onElicitation`, roots through `roots`.
  - Each retry uses a new id, the original params, this round's `inputResponses`, and the exact `requestState`.
  - `requestState`-only results are retried with a growing pause.
  - `maxInputRounds` defaults to 16.
- **Elicitation in both eras** through one `onElicitation` handler:
  - 2025 `elicitation/create` requests and 2026 `input_required` results.
  - It declares the `elicitation` capability for `elicitationModes` (default `["form"]`).
- **`listen(filters)`:**
  - Modern: a `subscriptions/listen` stream. Its acknowledgement is correlated by subscription id, and change notifications reach `onNotification` listeners.
  - Legacy: it reports what the server's capabilities promise and sends nothing.
- **`cacheHints(method)`:** `ttlMs` and `cacheScope` of the latest first page of a list.
- **Broken modern response streams:** they lose the request (SEP-2575).
  - Safe requests are re-issued once with a new id.
  - **Deviation from the spec's MUST:** a `tools/call` is re-issued only when the tool is annotated `readOnlyHint` or `idempotentHint`. Other calls fail with `data.streamBroken`, because they may have had side effects.
- `extensions` field on `ClientCapabilities` and `ServerCapabilities`.

### Fixed after review

All of these have regression tests in `test/modern.test.ts`, under "review regressions".

- **`listen()` removed its notification listener twice.** That could delete a later subscription's listener, or a user's listener. Disposers are now idempotent, and `onNotification`'s disposer only removes its own listener set.
- **Probe outages read as legacy.** HTTP outages (403, 429, 5xx) carrying JSON-RPC bodies, and broken probe streams, were read as a legacy server. Error bodies are now delivered in-band only for 400 and 404; broken streams are errors.
- **Server-ended stdio subscriptions never settled `done`.** Ending one with `notifications/cancelled` now settles it.
- **A session id on the probe response was kept for the modern connection.**
- **Modern input requests ignored handlers set with `setRequestHandler`,** such as sampling or a custom elicitation handler.
- **Broken-stream re-issue now uses an allowlist.** Custom and extension methods are never re-issued.
- **`list_changed` notifications now invalidate cache hints.**
- **Legacy `connect()` return value:** it returns the full `initialize` result again, and `era` can no longer be overridden by the server.

### Not done

- Legacy HTTP+SSE (2024-11-05) transport.
- Sampling input requests.
- `prompts/get`.
- Re-probing a cached era when it later fails, which is left to the caller.

## [Unreleased]

### Fixed

- OAuth metadata parsing and `startAuthorization()` now accept only `http:` and `https:` URLs. Before, a server could supply a `file:` or custom protocol authorization endpoint (for example `search-ms:`), which the platform URL handler would launch on sign-in.
- Fixed the excerpt of an HTTP error body in Streamable HTTP errors keeping the whole response body alive ([#9265](https://github.com/earendil-works/pi/issues/9265))

## [1.4.0] - 2026-10-21

## [1.3.0] - 2026-10-15

## [1.2.0] - 2026-10-12

### Breaking Changes

- Changed `CallToolResult.structuredContent` from `Record<string, unknown>` to `unknown`: `callTool()` now accepts any JSON value as structured content, including arrays and `null`, as MCP 2026-07-28 allows, instead of failing with "Invalid MCP tools/call structured content" ([#10416](https://github.com/earendil-works/pi/issues/10416))

### Fixed

- Fixed `authorizeMcp()` exchanging an authorization code whose `iss` parameter could not be checked because no authorization server metadata was discovered. It now throws `OAuthIssuerMismatchError`, whose `expected` is `undefined` in that case (RFC 9207). Reported by [@AizenvoltPrime](https://github.com/AizenvoltPrime)
- Fixed `StreamableHttpTransport` retrying a request after an authorization refresh even though the caller had already cancelled it or it had timed out, so the server still executed it. `McpTransport.send()` now takes an optional `signal`, which `McpClient` aborts once a request settles ([#10598](https://github.com/earendil-works/pi/issues/10598))

## [1.1.0] - 2026-10-07

### Added

- Added a `signal` option to `authorizeMcp()`, `registerClient()`, the token request functions, and the discovery functions, which aborts their requests. An aborted refresh no longer falls back to a new authorization ([#10565](https://github.com/earendil-works/pi/issues/10565))

### Fixed

- Fixed `StreamableHttpTransport.close()` calling `AuthProvider.token()`, which could refresh tokens over the network before the session DELETE and delay closing; the DELETE now reuses the token of the last request ([#10565](https://github.com/earendil-works/pi/issues/10565))

## [1.0.4] - 2026-10-05

### Fixed

- Fixed dynamic client registration failing on OpenID Connect authorization servers with `invalid_redirect_uri` for loopback redirect URIs. `registerClient()` now sends `application_type` (MCP SEP-837), derived from `redirect_uris` when `OAuthClientMetadata.application_type` is not set: `native` for loopback hosts and custom schemes, otherwise `web` ([#10493](https://github.com/earendil-works/pi/issues/10493))

## [1.0.3] - 2026-10-05

## [1.0.2] - 2026-10-04

## [1.0.1] - 2026-10-03

### Breaking Changes

- `OAuthClientProvider.clientMetadataUrl` is replaced by `clientMetadataDocument(metadata)`, which returns the document URL and its redirect URI per authorization server, or `undefined` to register dynamically. It is called whenever no client information is stored, also when the server does not advertise support, and the document is no longer stored as client information ([#10302](https://github.com/earendil-works/pi/issues/10302))

### Added

- `McpOAuthProviderOptions.clientMetadataDocument`, `OAuthCallbackServerOptions.extraPaths`, and a `path` argument for `OAuthCallbackServer.waitForCallback` that rejects responses on other paths ([#10302](https://github.com/earendil-works/pi/issues/10302))

## [1.0.0] - 2026-10-01

### Added

- Added an `authorizationServerMetadataUrl` option to `authorizeMcp()` to use a configured authorization server metadata document instead of discovery ([#10172](https://github.com/earendil-works/pi/issues/10172)).
- Added an `iss` option to `authorizeMcp()`. The authorization code is only exchanged when `iss` names the flow's authorization server, or is absent and the server's metadata does not set `authorization_response_iss_parameter_supported` (RFC 9207).
- Added `stepUpScope()`, which combines the scopes of an `insufficient_scope` challenge with the scopes granted so far.

### Fixed

- Fixed OAuth token and client registration responses with an empty or `null` optional field (such as `"scope": ""`) failing with `Invalid scope` and similar errors; such fields are now treated as absent ([#10266](https://github.com/earendil-works/pi/issues/10266)).
- Fixed `expires_in: null` in a token response marking the access token as already expired.
- Fixed invalid URLs in protected resource metadata aborting OAuth discovery instead of falling back to the MCP server's origin.
- Fixed an empty requested scope, from `scope=""` in a `WWW-Authenticate` challenge or an empty `scopes_supported`, overriding the next scope source.
- Fixed list pagination failing with a duplicate cursor error when a server ends pagination with `nextCursor: ""` or `null`.
- Fixed step-up authorization in `adaptOAuthProvider()` requesting only the scopes of the `insufficient_scope` challenge. The new token lost the scopes granted before, so other requests failed with `insufficient_scope` again. Tokens now record their granted scope, which is the requested scope when the token response omits `scope`.

## [0.99.2] - 2026-09-30

### Fixed

- Fixed `StreamableHttpTransport` failing every request on Cloudflare Workers with `Illegal invocation` by calling `fetch`, including `UnauthorizedContext.fetch`, without a receiver ([#10188](https://github.com/earendil-works/pi/issues/10188))

## [0.99.1] - 2026-09-29

## [0.99.0] - 2026-09-29

### Added

- Added a standalone MCP client with JSON-RPC lifecycle, tool discovery and calls, cancellation, progress, roots, stdio and Streamable HTTP transports, and an in-memory testing transport.
