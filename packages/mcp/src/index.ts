export type { AuthProvider, McpFetch, UnauthorizedContext } from "./auth-provider.ts";
export {
	McpClient,
	type McpClientOptions,
	type McpConnectResult,
	type McpRequestOptions,
	type McpSubscription,
} from "./client.ts";
// Plugboard fork: protocol 2026-07-28.
export {
	type ClassifyContext,
	classifyProbe,
	McpProbeClosedError,
	type NegotiationMode,
	type ProbeVerdict,
} from "./negotiation.ts";
export {
	type ElicitationContext,
	type ElicitationHandler,
	type ElicitFormRequest,
	type ElicitRequestParams,
	type ElicitResult,
	type ElicitUrlRequest,
} from "./protocol/elicitation.ts";
export { encodeHeaderValue, headerParams, paramHeaders, standardHeaders } from "./protocol/headers.ts";
export {
	type CacheHints,
	type DiscoverResult,
	type InputRequest,
	type InputRequiredResult,
	META_KEYS,
	MODERN_ERROR_CODES,
	MODERN_PROTOCOL_VERSION,
	MODERN_PROTOCOL_VERSIONS,
	type ProtocolEra,
	type SubscriptionFilters,
} from "./protocol/modern.ts";
export {
	type AudioContent,
	type BlobResourceContents,
	type CallToolResult,
	type ContentAnnotations,
	type ContentBlock,
	type EmbeddedResourceContent,
	type ImageContent,
	type LlmContent,
	type ResourceLinkContent,
	type TextContent,
	type TextResourceContents,
	toLlmContent,
} from "./protocol/content.ts";
export {
	isJsonRpcNotification,
	isJsonRpcRequest,
	isJsonRpcResponse,
	JSON_RPC_ERROR_CODES,
	type JsonRpcErrorObject,
	type JsonRpcErrorResponse,
	type JsonRpcId,
	type JsonRpcMessage,
	type JsonRpcNotification,
	type JsonRpcRequest,
	type JsonRpcResponse,
	type JsonRpcSuccessResponse,
	McpAbortError,
	McpConnectionClosedError,
	McpError,
	McpTimeoutError,
	parseJsonRpcMessage,
} from "./protocol/jsonrpc.ts";
export {
	type CancelledNotification,
	type ClientCapabilities,
	type Icon,
	type Implementation,
	type InitializeParams,
	type InitializeResult,
	LATEST_PROTOCOL_VERSION,
	type ListResourcesResult,
	type ListResourceTemplatesResult,
	type ListToolsResult,
	type ProgressNotification,
	type ReadResourceResult,
	type Resource,
	type ResourceTemplate,
	type Root,
	type ServerCapabilities,
	SUPPORTED_PROTOCOL_VERSIONS,
	type SupportedProtocolVersion,
	type Tool,
	type ToolAnnotations,
	type ToolExecution,
} from "./protocol/types.ts";
export { StdioTransport, type StdioTransportOptions } from "./transports/stdio.ts";
export {
	type ConsumeSseOptions,
	consumeSseStream,
	McpAuthRequiredError,
	McpHttpError,
	McpSessionExpiredError,
	type SseEvent,
	StreamableHttpTransport,
	type StreamableHttpTransportOptions,
} from "./transports/streamable-http.ts";
export type {
	McpTransport,
	McpTransportCloseListener,
	McpTransportErrorListener,
	McpTransportMessageListener,
	McpTransportSendOptions,
} from "./transports/transport.ts";
