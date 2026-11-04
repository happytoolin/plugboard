import { describe, expect, it } from "bun:test";
import { declareTools, hoistRepeatedTypes } from "../src/codemode/declarations.ts";
import { modelJson } from "../src/codemode/overview.ts";

/** What declarations and results cost the model, in tokens. */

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
