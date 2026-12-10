#!/usr/bin/env node
// A sample MCP server for trying Plugboard's newer features. It speaks MCP 2026-07-28 over stdio.
//
// - Events (Events extension):
//   - clock.tick (poll): fires every 30 seconds on its own.
//   - message.posted (push or poll): fires when post_message is called; `channel` narrows it.
//   - deploy.finished (webhook only): listed so you can see what can't be followed.
// - A skill (Skills extension): skill://posting-etiquette/SKILL.md, with a reference file.
// - Tools: post_message and list_messages.
//
// Add it to Plugboard:  plug add sample -- node <path to this file>
// Then: plug events sample, or the sample server's page in the app.
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

const VERSION = "2026-07-28";
const EVENTS = "io.modelcontextprotocol/events";
const SKILLS = "io.modelcontextprotocol/skills";
const SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";
const TICK_MS = 30_000;
const HEARTBEAT_MS = 15_000;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ jsonrpc: "2.0", method, params });

// What happened, in order. An event's position in its list is its cursor, so polls resume exactly.
const ticks = [];
const messages = [];
setInterval(() => {
	ticks.push({ eventId: `tick-${ticks.length + 1}`, name: "clock.tick", timestamp: new Date().toISOString(), data: { count: ticks.length + 1, at: new Date().toLocaleTimeString("en-US") } });
}, TICK_MS).unref();

// Open events/stream requests: id → { channel }.
const streams = new Map();
setInterval(() => {
	for (const id of streams.keys()) notify("notifications/events/heartbeat", { cursor: String(messages.length), _meta: { [SUBSCRIPTION]: id } });
}, HEARTBEAT_MS).unref();

const EVENT_TYPES = [
	{
		name: "clock.tick",
		description: "Fires every 30 seconds, so there is always something to see.",
		delivery: ["poll"],
		inputSchema: { type: "object", properties: {} },
		payloadSchema: { type: "object", properties: { count: { type: "integer" }, at: { type: "string" } } },
	},
	{
		name: "message.posted",
		description: "Someone posted a message (call post_message to make one).",
		delivery: ["push", "poll"],
		inputSchema: { type: "object", properties: { channel: { type: "string", description: "Only this channel" } } },
		payloadSchema: { type: "object", properties: { channel: { type: "string" }, text: { type: "string" }, id: { type: "string" } } },
	},
	{
		name: "deploy.finished",
		description: "A deploy finished. Delivered by webhook only.",
		delivery: ["webhook"],
		inputSchema: { type: "object", properties: {} },
	},
];

const TOOLS = [
	{
		name: "post_message",
		description: "Post a message to a channel. Fires the message.posted event.",
		inputSchema: { type: "object", properties: { channel: { type: "string" }, text: { type: "string" } }, required: ["text"] },
	},
	{ name: "list_messages", description: "Messages posted so far, newest last.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
];

const SKILL_FILES = {
	"skill://posting-etiquette/SKILL.md": "---\nname: posting-etiquette\ndescription: How to write messages for the sample server's channels\n---\n\nKeep messages short and say what changed. Read references/TONE.md before posting to #general.\n",
	"skill://posting-etiquette/references/TONE.md": "Plain words. One idea per message. No emoji in #general.\n",
};
const digest = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const SKILL = {
	uri: "skill://posting-etiquette/SKILL.md",
	frontmatter: { name: "posting-etiquette", description: "How to write messages for the sample server's channels" },
	resources: Object.entries(SKILL_FILES).map(([uri, text]) => ({ uri, digest: digest(text), size: Buffer.byteLength(text) })),
};

/** Events after `cursor` (null: none, start from now), for one subscription's arguments. */
function poll(name, args, cursor) {
	const list = name === "clock.tick" ? ticks : messages;
	const from = cursor === null || cursor === undefined ? list.length : Number(cursor);
	const start = Number.isInteger(from) && from >= 0 && from <= list.length ? from : list.length;
	const events = list.slice(start).filter((event) => !args?.channel || event.data.channel === args.channel);
	return { events, cursor: String(list.length), truncated: start !== from && cursor !== null && cursor !== undefined, hasMore: false, nextPollMs: name === "clock.tick" ? 10_000 : 5_000 };
}

const capabilities = { tools: {}, resources: {}, extensions: { [EVENTS]: {}, [SKILLS]: {} } };

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		continue;
	}
	if (message.method === "notifications/cancelled") streams.delete(message.params?.requestId);
	if (!("id" in message) || !message.method) continue;
	const { id, method, params = {} } = message;
	const reply = (result) => send({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
	const fail = (code, text, data) => send({ jsonrpc: "2.0", id, error: { code, message: text, ...(data ? { data } : {}) } });
	switch (method) {
		case "server/discover":
			reply({ supportedVersions: [VERSION], capabilities, instructions: "A sample server for trying events and skills.", _meta: { "io.modelcontextprotocol/serverInfo": { name: "plugboard-sample", version: "1.0.0" } } });
			break;
		case "tools/list":
			reply({ tools: TOOLS });
			break;
		case "tools/call":
			if (params.name === "post_message") {
				const channel = params.arguments?.channel ?? "general";
				const text = String(params.arguments?.text ?? "");
				const event = { eventId: `msg-${messages.length + 1}`, name: "message.posted", timestamp: new Date().toISOString(), data: { id: `m${messages.length + 1}`, channel, text } };
				messages.push(event);
				for (const [streamId, stream] of streams) {
					if (stream.channel && stream.channel !== channel) continue;
					notify("notifications/events/event", { ...event, cursor: String(messages.length), _meta: { [SUBSCRIPTION]: streamId } });
				}
				reply({ content: [{ type: "text", text: `Posted to #${channel}.` }] });
			} else if (params.name === "list_messages") {
				reply({ content: [{ type: "text", text: JSON.stringify(messages.map((event) => event.data)) }], structuredContent: { messages: messages.map((event) => event.data) } });
			} else fail(-32602, `Unknown tool ${params.name}`);
			break;
		case "events/list":
			reply({ events: EVENT_TYPES });
			break;
		case "events/poll":
			if (params.name === "clock.tick" || params.name === "message.posted") reply(poll(params.name, params.arguments, params.cursor));
			else if (params.name === "deploy.finished") fail(-32026, "Unsupported", { feature: "deliveryMode", value: "poll" });
			else fail(-32023, "NotFound", { kind: "event" });
			break;
		case "events/stream":
			if (params.name !== "message.posted") {
				fail(params.name === "clock.tick" || params.name === "deploy.finished" ? -32026 : -32023, params.name === "clock.tick" || params.name === "deploy.finished" ? "Unsupported" : "NotFound");
				break;
			}
			streams.set(id, { channel: params.arguments?.channel });
			notify("notifications/events/active", { cursor: String(messages.length), truncated: false, heartbeatMs: HEARTBEAT_MS, _meta: { [SUBSCRIPTION]: id } });
			// Events since the cursor, as a stream resumes.
			for (const event of poll("message.posted", params.arguments, params.cursor).events) notify("notifications/events/event", { ...event, _meta: { [SUBSCRIPTION]: id } });
			break;
		case "skills/list":
			reply({ skills: [SKILL] });
			break;
		case "skills/get":
			if (params.uri === SKILL.uri) reply({ skill: SKILL });
			else fail(-32602, "Not a skill");
			break;
		case "resources/list":
			reply({ resources: Object.keys(SKILL_FILES).map((uri) => ({ uri, name: uri.split("/").pop(), mimeType: "text/markdown" })) });
			break;
		case "resources/read":
			if (SKILL_FILES[params.uri] !== undefined) reply({ contents: [{ uri: params.uri, mimeType: "text/markdown", text: SKILL_FILES[params.uri] }] });
			else fail(-32602, `No resource ${params.uri}`);
			break;
		default:
			fail(-32601, `Method not found: ${method}`);
	}
}
