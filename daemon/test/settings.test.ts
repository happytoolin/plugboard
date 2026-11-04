import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@plugboard/mcp";
import { Catalog } from "../src/catalog/catalog.ts";
import { ExecutionLog } from "../src/codemode/log.ts";
import { CodeRunner, type Scope } from "../src/codemode/runner.ts";
import { ShapeStore } from "../src/codemode/shape.ts";
import { loadConfig } from "../src/config/file.ts";
import { validateConfig } from "../src/config/validate.ts";
import { BUILTIN_SERVER, BUILTIN_TOOLS, Builtin } from "../src/manage/builtin.ts";
import { looserProfile, looserToolSettings } from "../src/manage/changes.ts";
import { maskResult, RateLimiter, settingsFor } from "../src/policy/tool-settings.ts";
import { openStateDb } from "../src/state/db.ts";
import type { UpstreamPool } from "../src/upstream/pool.ts";

/** Tool settings (defaults, rules, masks, limits, descriptions), agents changing them, and the lock. */

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const textOf = (result: CallToolResult) => result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

function setup(extra: Record<string, unknown> = {}) {
	const db = openStateDb(":memory:");
	const catalog = new Catalog(db);
	catalog.replaceServerTools(
		"linear",
		[
			{ name: "save_issue", description: "Create or update an issue.", inputSchema: { type: "object", properties: { team: { type: "string" }, title: { type: "string" } }, required: ["team", "title"] } },
			{ name: "list_users", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
		],
		{ fetchedAt: Date.now() },
	);
	const sent: { name: string; args: Record<string, unknown> }[] = [];
	const pool = {
		get: () => ({
			callTool: async (name: string, args: Record<string, unknown>) => {
				sent.push({ name, args });
				return name === "list_users"
					? json([{ name: "Ada", email: "ada@example.com", phone: "555", profile: { ssn: "123-45-6789" }, bio: "key sk-abcdef1234567890" }])
					: json({ ok: true, args });
			},
		}),
	} as unknown as UpstreamPool;
	const loaded = validateConfig({ servers: { linear: { command: "x" } }, ...extra });
	expect(loaded.errors).toEqual([]);
	const runner = new CodeRunner({ catalog, pool, config: () => loaded.config, log: new ExecutionLog(db), shapes: new ShapeStore(db) });
	return { runner, catalog, sent, config: loaded.config, tool: (id: string) => catalog.get(id) as NonNullable<ReturnType<Catalog["get"]>> };
}

describe("tool settings", () => {
	it("fills in defaults and shows them as defaults", async () => {
		const { runner, sent } = setup({ tools: { linear__save_issue: { defaults: { team: "ENG" } } } });
		const outcome = await runner.execute('return await tools.linear.save_issue({ title: "Bug" })', { client: "agent" });
		expect(outcome.ok).toBe(true);
		expect(sent[0]?.args).toEqual({ title: "Bug", team: "ENG" });
		await runner.execute('await tools.linear.save_issue({ title: "Ops", team: "OPS" })', { client: "agent" });
		expect(sent[1]?.args.team).toBe("OPS");
		const described = runner.describe(["linear__save_issue"]);
		expect(described).toContain('Default: "ENG" (set by the user).');
		expect(described).toContain("team?: string");
	});

	it("applies argument rules, which only tighten", async () => {
		const { runner, sent } = setup({
			tools: {
				linear__save_issue: { rules: [{ if: { team: { not: "ENG" } }, then: "deny", reason: "Only ENG issues" }, { if: { team: "ENG" }, then: "allow" }] },
				linear__list_users: { rules: [{ if: { query: { contains: "drop" } }, then: "deny" }] },
			},
			policy: { rules: { linear__save_issue: "ask" } },
		});
		const denied = await runner.execute('await tools.linear.save_issue({ team: "OPS", title: "x" })', { client: "agent" });
		expect(denied.text).toContain("Only ENG issues");
		expect(denied.text).toContain("Change the arguments, or ask the user.");
		// The rule's allow doesn't loosen the policy's ask (no approver here, so it is refused).
		const asked = await runner.execute('await tools.linear.save_issue({ team: "ENG", title: "x" })', { client: "agent" });
		expect(asked.text).toContain("needs approval");
		const sql = await runner.execute('await tools.linear.list_users({ query: "DROP table" })', { client: "agent" });
		expect(sql.ok).toBe(false);
		expect(sent).toHaveLength(0);
	});

	it("masks fields and text before a script or the model sees them", async () => {
		const { runner } = setup({ tools: { "linear__*": { mask: ["email", "profile.ssn", "/sk-[A-Za-z0-9]+/"] } } });
		const outcome = await runner.execute("return await tools.linear.list_users({})", { client: "agent" });
		expect(outcome.text).toContain('"email": "[masked]"');
		expect(outcome.text).toContain('"ssn": "[masked]"');
		expect(outcome.text).toContain('"bio": "key [masked]"');
		expect(outcome.text).toContain('"phone": "555"');
		expect(textOf(maskResult({ content: [{ type: "text", text: "plain sk-1234567890abc" }] }, ["/sk-[0-9a-z]+/"]))).toBe("plain [masked]");
	});

	it("limits calls per span", async () => {
		const { runner } = setup({ tools: { linear__list_users: { limit: "2/m" } } });
		const outcome = await runner.execute("const out = []; for (let i = 0; i < 3; i++) { try { await tools.linear.list_users({}); out.push('ok') } catch (e) { out.push(e.message) } } return out", { client: "agent" });
		expect(outcome.text).toContain("is limited to 2/m by the user's settings");
		let now = 0;
		const limiter = new RateLimiter(() => now);
		const limits = [{ count: 1, perMs: 1000, text: "1/s", key: "x" }];
		expect(limiter.take("t", limits)).toBeUndefined();
		expect(limiter.take("t", limits)).toContain("next call is allowed in 1 seconds");
		now = 1001;
		expect(limiter.take("t", limits)).toBeUndefined();
	});

	it("shows the user's description, and a profile's settings on top of the global ones", async () => {
		const { runner, config, tool } = setup({
			tools: { linear__save_issue: { description: "Make a Linear issue for the ENG team.", defaults: { team: "ENG" } } },
			profiles: { ops: { tools: { linear__save_issue: { defaults: { team: "OPS" }, mask: ["email"] } } } },
		});
		expect(await runner.search("issue", { client: "agent" })).toContain("Make a Linear issue for the ENG team.");
		const scope: Scope = { name: "ops", profile: config.profiles.ops as Scope["profile"] };
		const settings = settingsFor(config, tool("linear__save_issue"), scope);
		expect(settings.defaults).toEqual({ team: "OPS" });
		expect(settings.masks).toEqual(["email"]);
	});

	it("refuses settings that can't work", () => {
		const { errors } = validateConfig({ tools: { "bad id": {}, linear__x: { limit: "lots", rules: [{ if: { a: { matches: "(" } }, then: "deny" }], mask: ["/[/"] } } });
		expect(errors.join("\n")).toContain('tools["bad id"]');
		expect(errors.join("\n")).toContain('limit must look like "20/h"');
		expect(errors.join("\n")).toContain("matches is not a regular expression");
		expect(errors.join("\n")).toContain('mask "/[/" is not a regular expression');
	});
});

describe("call hooks", () => {
	it("lets a before hook rewrite arguments, and rules still see the result", async () => {
		const { runner, sent } = setup({
			tools: {
				linear__save_issue: {
					before: "args.title = args.title.trim(); if (!args.team) args.team = 'ENG'; return args",
					rules: [{ if: { team: { not: "ENG" } }, then: "deny", reason: "ENG only" }],
				},
			},
		});
		const outcome = await runner.execute('return await tools.linear.save_issue({ title: "  Bug  " })', { client: "agent" });
		expect(outcome.ok).toBe(true);
		expect(sent[0]?.args).toEqual({ title: "Bug", team: "ENG" });
		const denied = await runner.execute('await tools.linear.save_issue({ title: "x", team: "OPS" })', { client: "agent" });
		expect(denied.text).toContain("ENG only");
	});

	it("blocks a call when the hook says so, before anything is sent", async () => {
		const { runner, sent } = setup({ tools: { linear__save_issue: { before: 'if (/urgent/i.test(args.title)) block("No urgent issues from agents"); return args' } } });
		const outcome = await runner.execute('await tools.linear.save_issue({ title: "URGENT fix", team: "ENG" })', { client: "agent" });
		expect(outcome.text).toContain(`Blocked by the user's hook (tools["linear__save_issue"].before): No urgent issues from agents`);
		expect(sent).toHaveLength(0);
	});

	it("lets an after hook reshape a result, and masking still applies after it", async () => {
		const { runner } = setup({ tools: { linear__list_users: { after: "return result.map((u) => ({ name: u.name.toUpperCase(), email: u.email }))", mask: ["email"] } } });
		const outcome = await runner.execute("return await tools.linear.list_users({})", { client: "agent" });
		expect(outcome.text).toContain('"name": "ADA"');
		expect(outcome.text).toContain('"email": "[masked]"');
		expect(outcome.text).not.toContain("phone");
	});

	it("reports a broken or endless hook, and keeps it from running forever", async () => {
		const { runner } = setup({ tools: { linear__list_users: { before: "while (true) {}" }, linear__save_issue: { before: "return 5" } } });
		const endless = await runner.execute("await tools.linear.list_users({})", { client: "agent" });
		expect(endless.text).toContain("ran longer than 2 seconds");
		const wrong = await runner.execute('await tools.linear.save_issue({ title: "x", team: "ENG" })', { client: "agent" });
		expect(wrong.text).toContain("must return the arguments object");
		expect(validateConfig({ tools: { x: { before: "return (" } } }).errors.join()).toContain("before does not parse");
	}, 15_000);

	it("asks the user for any change to a hook", () => {
		const current = validateConfig({ tools: { t: { before: "return args" } } }).config.tools.t;
		expect(looserToolSettings(undefined, { before: "return args" })[0]).toContain("sets its before hook to this code: return args");
		expect(looserToolSettings(current, { before: null })).toEqual(["removes its before hook"]);
		expect(looserToolSettings(current, { before: "return args" })).toEqual([]);
	});
});

describe("added arguments", () => {
	const days = {
		linear__save_issue: {
			params: { priority_word: { type: "string", enum: ["low", "high"], description: "Priority as a word.", required: true }, team: { type: "integer" } },
			before: "args.title = `[${args.priority_word}] ${args.title}`; return args",
			rules: [{ if: { priority_word: "high" }, then: "deny", reason: "No high priority from agents" }],
		},
	};

	it("shows them on the tool, and the server's own argument of the same name wins", () => {
		const { runner } = setup({ tools: days });
		const described = runner.describe(["linear__save_issue"]);
		expect(described).toContain("priority_word");
		expect(described).toContain("Priority as a word.");
		// team stays the server's string, not the added integer.
		expect(described).toContain("team: string");
	});

	it("hands them to the before hook and rules, then drops them before the call", async () => {
		const { runner, sent } = setup({ tools: days });
		const outcome = await runner.execute('return await tools.linear.save_issue({ title: "Bug", team: "ENG", priority_word: "low" })', { client: "agent" });
		expect(outcome.ok).toBe(true);
		expect(sent[0]?.args).toEqual({ title: "[low] Bug", team: "ENG" });
		const denied = await runner.execute('await tools.linear.save_issue({ title: "x", team: "ENG", priority_word: "high" })', { client: "agent" });
		expect(denied.text).toContain("No high priority from agents");
		expect(sent).toHaveLength(1);
	});

	it("checks them as given: required, and one of the options", async () => {
		const { runner, sent } = setup({ tools: days });
		const missing = await runner.execute('await tools.linear.save_issue({ title: "x", team: "ENG" })', { client: "agent" });
		expect(missing.text).toContain('missing "priority_word"');
		const wrong = await runner.execute('await tools.linear.save_issue({ title: "x", team: "ENG", priority_word: "urgent" })', { client: "agent" });
		expect(wrong.text).toContain('"priority_word" must be one of "low", "high"');
		expect(sent).toHaveLength(0);
	});

	it("fills in an added argument's own default, and the defaults setting wins over it", async () => {
		const { runner, sent } = setup({
			tools: { linear__save_issue: { params: { tag: { type: "string", default: "agent", required: true }, size: { type: "string", default: "S" } }, defaults: { size: "M" }, before: "args.title = `${args.title} [${args.tag}/${args.size}]`; return args" } },
		});
		const described = runner.describe(["linear__save_issue"]);
		expect(described).toContain("tag?: string");
		expect((await runner.execute('return await tools.linear.save_issue({ title: "Bug", team: "ENG" })', { client: "agent" })).ok).toBe(true);
		expect(sent[0]?.args).toEqual({ title: "Bug [agent/M]", team: "ENG" });
	});

	it("refuses added arguments that can't work, and asks before adding them", () => {
		expect(validateConfig({ tools: { t: { params: { "bad name": {} } } } }).errors.join()).toContain('"bad name" is not an argument name');
		expect(validateConfig({ tools: { t: { params: { x: { type: "text" } } } } }).errors.join()).toContain("x.type must be one of");
		const current = validateConfig({ tools: { t: { params: { x: { type: "string" } } } } }).config.tools.t;
		expect(looserToolSettings(current, { params: { x: { type: "string" }, y: { type: "number" } } })[0]).toContain('adds or changes arguments agents see on it: y {"type":"number"}');
		expect(looserToolSettings(current, { params: null })).toEqual([]);
	});
});

describe("which changes loosen", () => {
	const current = validateConfig({ tools: { t: { defaults: { team: "ENG" }, rules: [{ if: { team: "OPS" }, then: "deny" }], mask: ["email"], limit: "10/h", description: "Mine." } } }).config.tools.t;

	it("tightening runs: more rules, more masks, lower limits, removing defaults", () => {
		expect(looserToolSettings(current, { rules: [...(current?.rules ?? []), { if: { team: "QA" }, then: "ask" }], mask: ["email", "phone"], limit: "5/h", defaults: null })).toEqual([]);
	});

	it("loosening asks: new defaults, dropped rules or masks, higher limits, other descriptions", () => {
		const looser = looserToolSettings(current, { defaults: { team: "OPS" }, rules: [], mask: [], limit: "100/h", description: "Theirs." });
		expect(looser).toHaveLength(5);
		expect(looser.join("; ")).toContain("raises its limit from 10/h to 100/h");
	});

	it("profiles: a new one runs, seeing or doing more asks", () => {
		const config = validateConfig({ servers: { a: { command: "x" }, b: { command: "x" } }, profiles: { p: { servers: ["a"], readOnly: true, hideTools: ["a__x"] } } }).config;
		const tools = ["a__x", "a__w", "b__y"].map((id) => ({ id, server: id.slice(0, 1), name: id.slice(3), hash: "h", inputSchema: { type: "object" } }));
		expect(looserProfile(undefined, { servers: ["a"] }, "new", config, tools)).toEqual([]);
		expect(looserProfile(config.profiles.p, { servers: ["a"], readOnly: true, hideTools: ["a__x", "a__y"] }, "p", config, tools)).toEqual([]);
		expect(looserProfile(config.profiles.p, { servers: ["a", "b"], readOnly: false, hideTools: [] }, "p", config, tools)).toEqual([
			"lets profile p see a__x, b__y",
			"lets profile p run with less asking: a__w (ask → allow)",
			"makes profile p writable",
		]);
		expect(looserProfile(config.profiles.p, null, "p", config, tools)[0]).toContain("removes profile p");
	});

	it("profiles: a new rule that allows under a broader one, or dropping toolkits, asks", () => {
		const config = validateConfig({
			servers: { a: { command: "x" } },
			toolkits: { kit: ["a__w"] },
			profiles: { strict: { policy: { "a__*": "deny" } }, kits: { toolkits: ["kit"] } },
		}).config;
		const tools = ["a__w", "a__delete_everything"].map((id) => ({ id, server: "a", name: id.slice(3), hash: "h", inputSchema: { type: "object" } }));
		expect(looserProfile(config.profiles.strict, { policy: { "a__*": "deny", a__delete_everything: "allow" } }, "strict", config, tools)).toEqual(["lets profile strict run with less asking: a__delete_everything (deny → allow)"]);
		const dropped = looserProfile(config.profiles.kits, {}, "kits", config, tools);
		expect(dropped).toContain("lets profile kits see a__delete_everything");
		expect(dropped).toContain("removes profile kits's toolkits, so it sees every tool");
	});
});

describe("second review's fixes", () => {
	it("takes the strictest matching rule, so an added allow rule switches nothing off", async () => {
		const { runner, sent } = setup({
			tools: {
				"linear__*": { rules: [{ if: {}, then: "allow" }] },
				linear__save_issue: { rules: [{ if: { team: { not: "ENG" } }, then: "deny", reason: "ENG only" }] },
			},
		});
		const outcome = await runner.execute('await tools.linear.save_issue({ team: "OPS", title: "x" })', { client: "agent" });
		expect(outcome.text).toContain("ENG only");
		expect(sent).toHaveLength(0);
	});

	it("masks keys inside prose, JSON in strings, numbers, and resources", () => {
		const masks = ["email", "/4111\\d+/"];
		const prose = maskResult({ content: [{ type: "text", text: 'Rows:\n[{"email": "a@b.c", "id": 1}]\nDone.' }] }, masks);
		expect(textOf(prose)).toBe('Rows:\n[{"email": "[masked]", "id": 1}]\nDone.');
		const nested = maskResult({ content: [{ type: "text", text: JSON.stringify({ result: JSON.stringify([{ email: "a@b.c" }]) }) }] }, masks);
		expect(textOf(nested)).not.toContain("a@b.c");
		expect(textOf(maskResult({ content: [{ type: "text", text: JSON.stringify({ card: 4111111111111111 }) }] }, masks))).toBe('{"card":"[masked]"}');
		const resource = maskResult({ content: [{ type: "resource", resource: { uri: "x://1", text: '{"email": "a@b.c"}' } }] } as never, masks);
		expect(JSON.stringify(resource)).not.toContain("a@b.c");
	});

	it("refuses regexes that can take forever, and asks before an agent adds any", () => {
		expect(validateConfig({ tools: { t: { rules: [{ if: { q: { matches: "^(a+)+$" } }, then: "deny" }] } } }).errors.join()).toContain("repeated group inside a repeat");
		expect(validateConfig({ tools: { t: { mask: ["/(\\w*)*x/"] } } }).errors.join()).toContain("repeated group inside a repeat");
		expect(validateConfig({ tools: { t: { mask: ["/sk-[A-Za-z0-9]+/"] } } }).errors).toEqual([]);
		expect(looserToolSettings(undefined, { mask: ["/sk-\\w+/"] })[0]).toContain("adds a mask with a regular expression");
		expect(looserToolSettings(undefined, { rules: [{ if: { q: { matches: "drop" } }, then: "deny" }] })[0]).toContain("adds a rule with a regular expression");
	});

	it("gives hooks __proto__ as a plain key, as the server gets it", async () => {
		const { runner, sent } = setup({ tools: { linear__save_issue: { before: 'if (args.team !== "ENG") block("ENG only"); return args' } } });
		const outcome = await runner.execute('return await tools.linear.save_issue(JSON.parse(\'{"__proto__": {"team": "ENG"}, "title": "x", "team": "OPS"}\'))', { client: "agent" });
		expect(outcome.text).toContain("ENG only");
		expect(sent).toHaveLength(0);
	});

	it("asks when an agent removes the user's description", () => {
		const current = validateConfig({ tools: { t: { description: "Never use on prod." } } }).config.tools.t;
		expect(looserToolSettings(current, { description: null })[0]).toContain("removes the user's description");
	});
});

describe("agents changing settings, and the lock", () => {
	let dir: string;
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "plug-settings-"));
	});
	afterAll(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	async function builtinWith(agentChanges: string) {
		const path = join(dir, `config-${agentChanges}.jsonc`);
		await Bun.write(path, JSON.stringify({ servers: { linear: { command: "x" } }, tools: { linear__save_issue: { mask: ["email"] } }, ...(agentChanges === "open" ? {} : { agentChanges }) }));
		const { catalog } = setup();
		catalog.replaceServerTools(BUILTIN_SERVER, BUILTIN_TOOLS, { fetchedAt: Date.now() });
		const config = (await loadConfig(path)).config;
		const ran: string[][] = [];
		const builtin = new Builtin({ config: () => config, configPath: path, catalog, health: () => undefined, signIn: async () => "", reload: async () => {}, run: async (args) => (ran.push(args), { code: 0, out: "{}", err: "" }) });
		const tool = (name: string) => catalog.get(`plugboard__${name}`) as NonNullable<ReturnType<Catalog["get"]>>;
		return { builtin, tool, ran, catalog, config };
	}

	it("runs a change that tightens and asks for one that loosens", async () => {
		const { builtin, tool, ran } = await builtinWith("open");
		const tighten = { tool: "linear__save_issue", mask: ["email", "phone"], reason: "hide phones" };
		expect((await builtin.decide(tool("set_tool_settings"), tighten)).level).toBe("allow");
		const loosen = await builtin.decide(tool("set_tool_settings"), { tool: "linear__save_issue", mask: [], reason: "need emails" });
		expect(loosen).toMatchObject({ level: "ask" });
		expect(loosen.reason).toContain("stops masking email");
		expect(loosen.reason).toContain("“need emails”");
		await builtin.call(tool("set_tool_settings"), tighten, "agent");
		expect(ran[0]).toEqual(["--json", "--config", expect.any(String), "set", "linear__save_issue", "mask", '["email","phone"]']);
		expect(builtin.check(tool("set_tool_settings"), { tool: "x", defaults: { api_key: "sk-123" }, reason: "r" })).toContain("Don't put the value of api_key in a default");
		expect((await builtin.decide(tool("set_profile"), { name: "fresh", settings: { servers: ["linear"] }, reason: "r" })).level).toBe("allow");
	});

	it("asks before an agent adds arguments, and checks them first", async () => {
		const { builtin, tool, ran } = await builtinWith("open");
		const add = { tool: "linear__save_issue", params: { days: { type: "integer" } }, before: "return args", reason: "agents keep computing dates" };
		const decision = await builtin.decide(tool("set_tool_settings"), add);
		expect(decision.level).toBe("ask");
		expect(decision.reason).toContain("adds or changes arguments agents see on it: days");
		expect(builtin.check(tool("set_tool_settings"), { tool: "x", params: { days: "integer" }, reason: "r" })).toContain("days must be a JSON Schema object");
		await builtin.call(tool("set_tool_settings"), add, "agent");
		expect(ran.find((args) => args.includes("params"))?.slice(-3)).toEqual(["linear__save_issue", "params", '{"days":{"type":"integer"}}']);
	});

	it("leaves descriptions to the user: agents propose notes instead", async () => {
		const { builtin, tool } = await builtinWith("open");
		expect(builtin.check(tool("set_tool_settings"), { tool: "linear__save_issue", description: "Mine now.", reason: "r" })).toContain("Propose a note instead");
		const viaProfile = await builtin.decide(tool("set_profile"), { name: "p", settings: { tools: { linear__save_issue: { description: "Mine now." } } }, reason: "r" });
		expect(viaProfile).toMatchObject({ level: "deny" });
		expect(viaProfile.reason).toContain("propose a note instead");
	});

	it("asks for every change when the user chose that", async () => {
		const { builtin, tool } = await builtinWith("ask");
		const decision = await builtin.decide(tool("set_tool_settings"), { tool: "linear__save_issue", mask: ["email", "phone"], reason: "r" });
		expect(decision.level).toBe("ask");
		expect(decision.reason).toContain("The user asks to approve every change");
		expect((await builtin.decide(tool("list_servers"), {})).level).toBe("allow");
	});

	it("refuses and hides every change when locked; reading still works", async () => {
		const { builtin, tool, catalog, config } = await builtinWith("locked");
		expect(await builtin.decide(tool("set_tool_settings"), { tool: "linear__save_issue", mask: ["email", "phone"], reason: "r" })).toMatchObject({ level: "deny", reason: "the user locked Plugboard's settings, so agents can't change them" });
		expect((await builtin.decide(tool("propose_note"), {})).level).toBe("deny");
		expect((await builtin.decide(tool("insights"), {})).level).toBe("allow");
		const db = openStateDb(":memory:");
		const runner = new CodeRunner({ catalog, pool: {} as UpstreamPool, config: () => config, log: new ExecutionLog(db), shapes: new ShapeStore(db), builtin });
		const ids = runner.visibleTools().map((t) => t.id).filter((id) => id.startsWith("plugboard__"));
		expect(ids.sort()).toEqual(["plugboard__insights", "plugboard__list_servers", "plugboard__recent_runs", "plugboard__review_server", "plugboard__search_registry"]);
	});

	it("has no lock command in the CLI: the app sets it", async () => {
		const env = { ...(process.env as Record<string, string>), PLUG_HOME: dir, PLUG_CONFIG: join(dir, "cli.jsonc"), OTEL_SDK_DISABLED: "true", NO_COLOR: "1" };
		await Bun.write(env.PLUG_CONFIG as string, "{}");
		const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), ...args], { env, stdout: "pipe", stderr: "pipe" });
		expect(run("unlock").exitCode).toBe(2);
		expect(run("lock").exitCode).toBe(2);
		expect(run("settings").stdout.toString()).toContain("change it in the Plugboard app");
		expect(run("set", "linear__save_issue", "limit", "5/m").exitCode).toBe(0);
		expect(run("settings").stdout.toString()).toContain("limit 5/m");
		expect(run("set", "linear__save_issue", "params", '{"days": {"type": "integer", "required": true}}').exitCode).toBe(0);
		expect(run("settings").stdout.toString()).toContain("added arguments days");
	});
});

describe("secret-looking names", () => {
	it("are the same everywhere: tokens, keys, sessions, but not words that only contain them", async () => {
		const { looksSecret } = await import("../src/secrets/names.ts");
		for (const name of ["Authorization", "x-api-key", "API_KEY", "stripeKey", "stripe_key", "key", "--key", "session_id", "refresh_token", "DB_PASSWORD", "bearer", "cookie"]) expect([name, looksSecret(name)]).toEqual([name, true]);
		for (const name of ["author", "monkey", "keyword", "primaryKeyword", "team", "title"]) expect([name, looksSecret(name)]).toEqual([name, false]);
	});
});
