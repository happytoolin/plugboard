import { describe, expect, it } from "bun:test";
import { declareTools, hoistRepeatedTypes } from "../src/codemode/declarations.ts";
import { modelJson } from "../src/codemode/overview.ts";
import { unwrapResult } from "../src/codemode/runner.ts";

/** What declarations and results look like to the model and to scripts. */

describe("hoistRepeatedTypes", () => {
	it("names an object type that repeats, once", () => {
		const range = { type: "object", properties: { operator: { type: "string", enum: ["<", ">", "="] }, value: { type: "number" } } };
		const text = declareTools([
			{ name: "s__search", description: "Search. Takes { operator?: string } in a comment.", inputSchema: { type: "object", properties: { a: range, b: range, c: range, d: { type: "string" } } }, execute: async () => undefined },
		]);
		expect(text.startsWith('type T1 = { operator?: "<" | ">" | "="; value?: number; };\n')).toBe(true);
		expect(text.match(/: T1;/g)).toHaveLength(3);
		expect(text).toContain("{ operator?: string } in a comment");
	});

	it("leaves types that appear less often, and avoids names already taken", () => {
		expect(hoistRepeatedTypes("a: { x: string; y: number; z: boolean; w: string; };")).toBe("a: { x: string; y: number; z: boolean; w: string; };");
		const t = "{ x: string; y: number; z: boolean; w: string; }";
		expect(hoistRepeatedTypes(`T1: string;\na: ${t};\nb: ${t};\nc: ${t};`)).toContain("type _T1 = ");
	});
});

describe("modelJson", () => {
	it("puts list items and keys on their own lines two levels deep, compact below", () => {
		expect(modelJson({ a: 1, list: [{ x: 1, y: [1, 2] }, { x: 2 }], skip: undefined, e: [] })).toBe('{\n "a": 1,\n "list": [\n  {"x":1,"y":[1,2]},\n  {"x":2}\n ],\n "e": []\n}');
		expect(modelJson([1, "a", null])).toBe('[\n 1,\n "a",\n null\n]');
		expect(modelJson("text")).toBe('"text"');
		expect(JSON.parse(modelJson({ deep: { er: { est: [1] } } }))).toEqual({ deep: { er: { est: [1] } } });
	});
});

describe("unwrapResult", () => {
	const status = { type: "text" as const, text: "successfully downloaded text file" };
	const file = (text: string, mimeType = "text/plain") => ({ type: "resource" as const, resource: { uri: "repo://go.mod", mimeType, text } });

	it("gives a file's contents when the server sends them as an embedded resource", () => {
		expect(unwrapResult({ content: [status, file("module x\n\ngo 1.27")] }, "gh__get_file")).toBe("module x\n\ngo 1.27");
		expect(unwrapResult({ content: [file('{"a":1}', "application/json")] }, "gh__get_file")).toEqual({ a: 1 });
		expect(unwrapResult({ content: [file("one"), file("two")] }, "gh__get_files")).toEqual([
			{ uri: "repo://go.mod", mimeType: "text/plain", text: "one" },
			{ uri: "repo://go.mod", mimeType: "text/plain", text: "two" },
		]);
	});

	it("ignores structured content that only repeats the content blocks", () => {
		const content = [status, file("module x")];
		expect(unwrapResult({ content, structuredContent: { content } }, "gh__get_file")).toBe("module x");
		expect(unwrapResult({ content: [status], structuredContent: { content: [], total: 1 } }, "t")).toEqual({ content: [], total: 1 });
	});

	it("keeps the old order otherwise: structured content, JSON text, then text", () => {
		expect(unwrapResult({ content: [{ type: "text", text: '{"a":1}' }], structuredContent: { b: 2 } }, "t")).toEqual({ b: 2 });
		expect(unwrapResult({ content: [{ type: "text", text: ' [1, 2] ' }] }, "t")).toEqual([1, 2]);
		expect(unwrapResult({ content: [{ type: "text", text: "plain" }] }, "t")).toBe("plain");
		expect(() => unwrapResult({ content: [{ type: "text", text: "nope" }], isError: true }, "t__x")).toThrow("t__x: nope");
	});
});
