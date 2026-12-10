// stdio MCP fixture for daemon tests. argv[2]: "legacy" (initialize) or "modern" (server/discover).
// Tools: echo_echo (text; its name repeats the server name on purpose), add (structured result), fail (isError).
// ECHO_META_LOG=path: append each tools/call _meta as a JSON line (trace propagation tests).
// argv[3] "extras" adds, for the live tests:
// - grow: adds a tool named by its "name" argument and announces it (tools/list_changed: pushed in the
//   legacy era, on the open subscriptions/listen stream in the modern era).
// - confirm: asks the user "Pay $5?" (elicitation: a server request in the legacy era, input_required in
//   the modern era) and says what came back.
// - slow: in the modern era, runs as a task when the request declares the Tasks extension (two polls
//   of "working", then the result); otherwise answers at once.
// - resources (notes://a, notes://b) and a prompt (greet).
// - modern only: a skill (Skills extension), skill://note-taking/SKILL.md with references/STYLE.md.
// - modern only: events (Events extension). Each grow is an event: tool.added (poll), tool.streamed
//   (push), plus tool.secret (poll, always Forbidden) and tool.hooked (webhook only).
// - hang: never answers. tick: answers after 2.5 s, reporting progress every 400 ms when asked to.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const era = process.argv[2] ?? "legacy";
const extras = process.argv[3] === "extras";
// A 1×1 PNG: the server's icon, as MCP 2025-11-25 servers send in serverInfo.
const ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TASKS = "io.modelcontextprotocol/tasks";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const complete = (result) => (era === "modern" ? { resultType: "complete", ...result } : result);
const tools = [
	{ name: "echo_echo", description: "Echo the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
	{
		name: "add",
		description: "Add two numbers.",
		inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
		outputSchema: { type: "object", properties: { sum: { type: "number" } } },
		annotations: { readOnlyHint: true },
	},
	{ name: "fail", description: "Always fails.", inputSchema: { type: "object" } },
];
if (extras) {
	tools.push(
		{ name: "grow", description: "Add a tool and announce the change.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
		{ name: "confirm", description: "Ask the user to confirm a payment.", inputSchema: { type: "object" } },
		{ name: "slow", description: "A long job (a task when the client takes tasks).", inputSchema: { type: "object" } },
		{ name: "hang", description: "Never answers.", inputSchema: { type: "object" } },
		{ name: "tick", description: "Answers after 2.5 s, with progress on the way.", inputSchema: { type: "object" } },
		{ name: "forever", description: "Reports progress every 300 ms and never answers.", inputSchema: { type: "object" } },
	);
}
const SKILLS = "io.modelcontextprotocol/skills";
const SKILL_FILES = {
	"skill://note-taking/SKILL.md": "---\nname: note-taking\ndescription: Write notes the way this team does\n---\n\nFollow references/STYLE.md.\n",
	"skill://note-taking/references/STYLE.md": "Short lines. No jargon.\n",
};
const SKILL_ENTRY = {
	uri: "skill://note-taking/SKILL.md",
	frontmatter: { name: "note-taking", description: "Write notes the way this team does" },
	resources: Object.entries(SKILL_FILES).map(([uri, text]) => ({ uri, digest: `sha256:${createHash("sha256").update(text).digest("hex")}`, size: Buffer.byteLength(text) })),
};
const EVENTS = "io.modelcontextprotocol/events";
const EVENT_TYPES = [
	{ name: "tool.added", description: "A tool was added", delivery: ["poll"], inputSchema: { type: "object", properties: { prefix: { type: "string" } } } },
	{ name: "tool.streamed", description: "A tool was added, as it happens", delivery: ["push"] },
	{ name: "tool.secret", description: "Never allowed", delivery: ["poll"] },
	{ name: "tool.hooked", description: "Webhooks only", delivery: ["webhook"] },
];
// Every grow, in order: an event's cursor is its index.
const happened = [];
// Open events/stream requests: id → the event name they follow.
const streams = new Map();
const occurrence = (index, name) => ({ eventId: `ev${index}`, name, timestamp: new Date().toISOString(), data: { tool: happened[index] } });
const capabilities = extras ? { tools: { listChanged: true }, resources: {}, prompts: {}, ...(era === "modern" ? { extensions: { [TASKS]: {}, [SKILLS]: {}, [EVENTS]: {} } } : {}) } : { tools: {} };
const QUESTION = { message: "Pay $5?", requestedSchema: { type: "object", properties: { ok: { type: "boolean", title: "Pay" } }, required: ["ok"] } };
const said = (answer) => `answer: ${answer?.action ?? "none"}${answer?.content ? ` ${JSON.stringify(answer.content)}` : ""}`;

// Open subscriptions/listen requests (modern): their ids, for the change notices.
const listeners = new Set();
const announce = () => {
	if (era === "legacy") return send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
	for (const id of listeners) send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: { _meta: { "io.modelcontextprotocol/subscriptionId": id } } });
};
// Requests this server sent the client (legacy elicitation), waiting for the reply.
const waiting = new Map();
let nextId = 1;
const ask = (params) =>
	new Promise((resolve) => {
		const id = `srv-${nextId++}`;
		waiting.set(id, resolve);
		send({ jsonrpc: "2.0", id, method: "elicitation/create", params });
	});
// Tasks (modern): id → polls left before it completes.
const tasks = new Map();
const task = (taskId, status, extra = {}) => ({ taskId, status, createdAt: new Date(0).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs: 60_000, pollIntervalMs: 50, ...extra });

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const message = JSON.parse(line);
	if (message.method === "notifications/cancelled") streams.delete(message.params?.requestId);
	if (!("id" in message)) continue;
	if (!("method" in message)) {
		waiting.get(message.id)?.(message.result);
		waiting.delete(message.id);
		continue;
	}
	const { id, method, params } = message;
	if (method === "tools/call" && process.env.ECHO_META_LOG) appendFileSync(process.env.ECHO_META_LOG, `${JSON.stringify(params._meta ?? {})}\n`);
	const reply = (result) => send({ jsonrpc: "2.0", id, result: complete(result) });
	const text = (value) => reply({ content: [{ type: "text", text: value }] });
	if (method === "server/discover" && era === "modern") {
		reply({ supportedVersions: ["2026-07-28"], capabilities, _meta: { "io.modelcontextprotocol/serverInfo": { name: "echo", version: "1", icons: [{ src: ICON, mimeType: "image/png", sizes: ["1x1"] }] } } });
	} else if (method === "initialize" && era === "legacy") {
		reply({ protocolVersion: "2025-11-25", capabilities, serverInfo: { name: "echo", version: "1", icons: [{ src: ICON, mimeType: "image/png", sizes: ["1x1"] }] } });
	} else if (method === "subscriptions/listen" && era === "modern") {
		// Stays open: no response until the client goes away.
		listeners.add(id);
		send({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { notifications: params.notifications, _meta: { "io.modelcontextprotocol/subscriptionId": id } } });
	} else if (method === "tools/list") {
		reply({ tools, ...(era === "modern" ? { ttlMs: 60000, cacheScope: "public" } : {}) });
	} else if (method === "tools/call" && params.name === "echo_echo") {
		text(`echo: ${params.arguments.text}`);
	} else if (method === "tools/call" && params.name === "add") {
		const sum = params.arguments.a + params.arguments.b;
		// a = -1: structuredContent as a list, as GitHub's server sends it (MCP wants an object).
		reply({ content: [{ type: "text", text: String(sum) }], structuredContent: params.arguments.a === -1 ? [sum] : { sum } });
	} else if (method === "tools/call" && params.name === "fail") {
		reply({ content: [{ type: "text", text: "it failed" }], isError: true });
	} else if (method === "tools/call" && params.name === "grow") {
		tools.push({ name: params.arguments.name, description: "A tool added at run time.", inputSchema: { type: "object" } });
		happened.push(params.arguments.name);
		for (const [streamId, name] of streams) {
			send({ jsonrpc: "2.0", method: "notifications/events/event", params: { ...occurrence(happened.length - 1, name), cursor: String(happened.length), _meta: { "io.modelcontextprotocol/subscriptionId": streamId } } });
		}
		text(`added ${params.arguments.name}`);
		announce();
	} else if (method === "tools/call" && params.name === "confirm") {
		if (era === "legacy") {
			// Answered later, when the client replies; other messages keep flowing meanwhile.
			void ask(QUESTION).then((answer) => text(said(answer)));
		} else if (params.inputResponses?.pay) {
			text(said(params.inputResponses.pay));
		} else {
			send({ jsonrpc: "2.0", id, result: { resultType: "input_required", inputRequests: { pay: { method: "elicitation/create", params: QUESTION } }, requestState: "confirm-1" } });
		}
	} else if (method === "tools/call" && params.name === "slow") {
		const declared = params._meta?.["io.modelcontextprotocol/clientCapabilities"]?.extensions?.[TASKS];
		if (era === "modern" && declared) {
			const taskId = `t${nextId++}`;
			tasks.set(taskId, 2);
			send({ jsonrpc: "2.0", id, result: { resultType: "task", ...task(taskId, "working", { statusMessage: "started" }) } });
		} else {
			text("slow: done at once");
		}
	} else if (method === "tools/call" && params.name === "hang") {
		// No answer, ever.
	} else if (method === "tools/call" && params.name === "forever") {
		const token = params._meta?.progressToken;
		let n = 0;
		if (token !== undefined) setInterval(() => send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ++n } }), 300);
	} else if (method === "tools/call" && params.name === "tick") {
		const token = params._meta?.progressToken;
		let n = 0;
		const timer = setInterval(() => {
			n++;
			if (token !== undefined) send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: n, total: 6 } });
			if (n === 6) {
				clearInterval(timer);
				text("tick: done");
			}
		}, 420);
	} else if (method === "tasks/get" && tasks.has(params.taskId)) {
		const left = tasks.get(params.taskId);
		if (left > 0) {
			tasks.set(params.taskId, left - 1);
			reply(task(params.taskId, "working", { statusMessage: `${left} to go` }));
		} else {
			reply(task(params.taskId, "completed", { result: { content: [{ type: "text", text: "slow: done as a task" }] } }));
		}
	} else if (method === "tasks/cancel" && tasks.has(params.taskId)) {
		tasks.delete(params.taskId);
		reply({});
	} else if (method === "resources/list" && extras) {
		reply({ resources: [{ uri: "notes://a", name: "a", mimeType: "text/plain" }, { uri: "notes://b", name: "b", description: "The second note" }] });
	} else if (method === "resources/templates/list" && extras) {
		reply({ resourceTemplates: [{ uriTemplate: "notes://{name}", name: "note" }] });
	} else if (method === "events/list" && extras && era === "modern") {
		reply({ events: EVENT_TYPES });
	} else if (method === "events/poll" && extras && era === "modern" && params.name === "tool.secret") {
		send({ jsonrpc: "2.0", id, error: { code: -32024, message: "Forbidden", data: { reason: "not for you" } } });
	} else if (method === "events/poll" && extras && era === "modern" && params.name === "tool.added") {
		const from = params.cursor === null || params.cursor === undefined ? happened.length : Number(params.cursor);
		const prefix = params.arguments?.prefix ?? "";
		const events = [];
		for (let i = from; i < happened.length; i++) if (happened[i].startsWith(prefix)) events.push(occurrence(i, "tool.added"));
		reply({ events, cursor: String(happened.length), truncated: false, hasMore: false, nextPollMs: 100 });
	} else if (method === "events/stream" && extras && era === "modern" && params.name === "tool.streamed") {
		streams.set(id, "tool.streamed");
		send({ jsonrpc: "2.0", method: "notifications/events/active", params: { cursor: String(happened.length), truncated: false, heartbeatMs: 30000, _meta: { "io.modelcontextprotocol/subscriptionId": id } } });
	} else if (method === "skills/list" && extras && era === "modern") {
		reply({ skills: [SKILL_ENTRY] });
	} else if (method === "skills/get" && extras && era === "modern") {
		if (params.uri === SKILL_ENTRY.uri) reply({ skill: SKILL_ENTRY });
		else send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Not a skill" } });
	} else if (method === "resources/read" && extras && SKILL_FILES[params.uri] !== undefined) {
		reply({ contents: [{ uri: params.uri, mimeType: "text/markdown", text: SKILL_FILES[params.uri] }] });
	} else if (method === "resources/read" && extras) {
		reply({ contents: [{ uri: params.uri, mimeType: "text/plain", text: `contents of ${params.uri}` }] });
	} else if (method === "prompts/list" && extras) {
		reply({ prompts: [{ name: "greet", description: "Greet someone.", arguments: [{ name: "who", required: true }] }] });
	} else if (method === "prompts/get" && extras && params.name === "greet") {
		reply({ description: "Greet someone.", messages: [{ role: "user", content: { type: "text", text: `Say hello to ${params.arguments?.who ?? "nobody"}.` } }] });
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
	}
}
