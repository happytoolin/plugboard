/**
 * Attribute names. Standard OpenTelemetry semantic conventions where they exist, `plugboard.*` for the
 * rest. The MCP and GenAI conventions are still incubating, so their names are copied here instead of
 * imported, as OpenTelemetry recommends: an upstream rename then cannot silently change our data.
 *
 * MCP conventions: https://opentelemetry.io/docs/specs/semconv/gen-ai/mcp/
 */

// Stable
export const ATTR_ERROR_TYPE = "error.type";
export const ATTR_HTTP_REQUEST_METHOD = "http.request.method";
export const ATTR_HTTP_RESPONSE_STATUS_CODE = "http.response.status_code";
export const ATTR_URL_PATH = "url.path";
export const ATTR_NETWORK_TRANSPORT = "network.transport";
export const ATTR_SERVICE_NAME = "service.name";
export const ATTR_SERVICE_VERSION = "service.version";

// Incubating (semantic-conventions 1.44)
export const ATTR_MCP_METHOD_NAME = "mcp.method.name";
export const ATTR_MCP_PROTOCOL_VERSION = "mcp.protocol.version";
export const ATTR_MCP_SESSION_ID = "mcp.session.id";
export const ATTR_JSONRPC_REQUEST_ID = "jsonrpc.request.id";
export const ATTR_RPC_JSONRPC_ERROR_CODE = "rpc.jsonrpc.error_code";
export const ATTR_GEN_AI_OPERATION_NAME = "gen_ai.operation.name";
export const ATTR_GEN_AI_TOOL_NAME = "gen_ai.tool.name";
export const ATTR_GEN_AI_TOOL_CALL_ID = "gen_ai.tool.call.id";
/** Opt-in in the conventions because payloads can be sensitive; see `trace.payloads`. */
export const ATTR_GEN_AI_TOOL_CALL_ARGUMENTS = "gen_ai.tool.call.arguments";
export const ATTR_GEN_AI_TOOL_CALL_RESULT = "gen_ai.tool.call.result";
export const ATTR_PROCESS_PID = "process.pid";
export const ATTR_SERVICE_INSTANCE_ID = "service.instance.id";

export const GEN_AI_OPERATION_EXECUTE_TOOL = "execute_tool";
export const NETWORK_TRANSPORT_PIPE = "pipe";
export const NETWORK_TRANSPORT_TCP = "tcp";

/** Plugboard's own attributes. */
export const PB = {
	/** Which kind of process: daemon, mcp (bridge or standalone), cli. A resource attribute. */
	role: "plugboard.role",
	/** Per-process counter set when a span starts: orders spans that share a timestamp. */
	seq: "plugboard.seq",
	server: "plugboard.server",
	client: "plugboard.client",
	toolId: "plugboard.tool.id",
	executionId: "plugboard.execution.id",
	era: "plugboard.upstream.era",
	connectionId: "plugboard.upstream.connection_id",
	negotiation: "plugboard.upstream.negotiation",
	stdioPid: "plugboard.upstream.pid",
	healthFrom: "plugboard.health.from",
	healthTo: "plugboard.health.to",
	policyLevel: "plugboard.policy.level",
	policyReason: "plugboard.policy.reason",
	approved: "plugboard.approval.approved",
	approvalMs: "plugboard.approval.wait_ms",
	approvalChannel: "plugboard.approval.channel",
	inflightServer: "plugboard.inflight.server",
	inflightTotal: "plugboard.inflight.total",
	queueMs: "plugboard.codemode.queue_ms",
	queueDepth: "plugboard.codemode.queue_depth",
	slotsActive: "plugboard.codemode.slots_active",
	budgetMs: "plugboard.codemode.budget_ms",
	calls: "plugboard.codemode.calls",
	outputChars: "plugboard.codemode.output_chars",
	truncated: "plugboard.codemode.truncated",
	resultRef: "plugboard.codemode.result_ref",
	code: "plugboard.codemode.code",
	argsBytes: "plugboard.tool.args_bytes",
	resultBytes: "plugboard.tool.result_bytes",
	isError: "plugboard.tool.is_error",
	/** The call was not sent: the same call kept failing (repeat guard). */
	held: "plugboard.tool.held",
	/** Which call hook ran (tools["…"].before or .after), and whether it changed anything. */
	hook: "plugboard.hook",
	hookChanged: "plugboard.hook.changed",
	/** The connection's profile (PLAN.md §15a). */
	profile: "plugboard.profile",
	/** A direct call's result was cut to an overview or trimmed by a view before the model saw it. */
	shaped: "plugboard.tool.shaped",
	toolsAdded: "plugboard.catalog.added",
	toolsRemoved: "plugboard.catalog.removed",
	toolsChanged: "plugboard.catalog.changed",
	toolCount: "plugboard.catalog.tools",
	command: "plugboard.cli.command",
	/** A call the upstream server ran as a task (Tasks extension): its id, and each status it reported. */
	taskId: "plugboard.task.id",
	taskStatus: "plugboard.task.status",
	/** An agent request paused for the user's answer in the agent's own window (MRTR rounds). */
	inputRound: "plugboard.input.round",
	inputAsked: "plugboard.input.asked",
} as const;
