import { describe, expect, it } from "bun:test";
import { ApiError, jsonBody, query, Router } from "../src/server/router.ts";

const request = (method: string, path: string, body?: string) => new Request(`http://127.0.0.1${path}`, { method, ...(body === undefined ? {} : { body }) });
const read = async (response: Response) => ({ status: response.status, body: await response.json() });

describe("Router", () => {
	const router = new Router()
		.get("/api/things", () => [1, 2])
		.post("/api/things", () => ({ made: true }))
		.get("/api/things/:id", ({ params }) => ({ id: params.id }))
		.get("/api/raw", () => new Response("plain", { headers: { "content-type": "text/plain" } }))
		.get("/api/missing", () => {
			throw ApiError.notFound("No thing named x.");
		})
		.get("/api/broken", () => {
			throw new TypeError("oops");
		})
		.post("/api/echo", async ({ request }) => jsonBody(request))
		.get("/api/search", ({ url }) => ({ q: query(url, "q", "<words>") }));

	it("sends a handler's value as JSON and a Response as it is", async () => {
		expect(await read(await router.handle(request("GET", "/api/things")))).toEqual({ status: 200, body: [1, 2] });
		expect(await read(await router.handle(request("POST", "/api/things")))).toEqual({ status: 200, body: { made: true } });
		expect(await (await router.handle(request("GET", "/api/raw"))).text()).toBe("plain");
	});

	it("decodes path parameters", async () => {
		expect((await read(await router.handle(request("GET", "/api/things/two%20words")))).body).toEqual({ id: "two words" });
		// A bad escape is passed through rather than failing the request.
		expect((await read(await router.handle(request("GET", "/api/things/100%")))).body).toEqual({ id: "100%" });
	});

	it("answers 404 for an unknown path and 405, with Allow, for the wrong method", async () => {
		expect(await read(await router.handle(request("GET", "/api/nowhere")))).toEqual({
			status: 404,
			body: { error: "There is no /api/nowhere in Plugboard's API.", code: "not_found" },
		});
		// A parameter matches one segment only.
		expect((await router.handle(request("GET", "/api/things/a/b"))).status).toBe(404);
		const wrong = await router.handle(request("DELETE", "/api/things"));
		expect(wrong.headers.get("allow")).toBe("GET, POST");
		expect(await read(wrong)).toEqual({ status: 405, body: { error: "/api/things takes GET, POST, not DELETE.", code: "method_not_allowed" } });
	});

	it("turns ApiError into its status and anything else into a 500", async () => {
		expect(await read(await router.handle(request("GET", "/api/missing")))).toEqual({ status: 404, body: { error: "No thing named x.", code: "not_found" } });
		const original = console.error;
		console.error = () => {};
		try {
			expect(await read(await router.handle(request("GET", "/api/broken")))).toEqual({ status: 500, body: { error: "oops", code: "internal" } });
		} finally {
			console.error = original;
		}
	});

	it("reads JSON bodies strictly, but takes an empty one as {}", async () => {
		expect((await read(await router.handle(request("POST", "/api/echo")))).body).toEqual({});
		expect((await read(await router.handle(request("POST", "/api/echo", '{"a":1}')))).body).toEqual({ a: 1 });
		expect(await read(await router.handle(request("POST", "/api/echo", "{nope")))).toEqual({
			status: 400,
			body: { error: "The request body isn't valid JSON.", code: "invalid_json" },
		});
		expect((await read(await router.handle(request("POST", "/api/echo", "[1]")))).body.code).toBe("bad_request");
		expect((await read(await router.handle(request("POST", "/api/echo", "null")))).body.code).toBe("bad_request");
	});

	it("names a missing query parameter", async () => {
		expect(await read(await router.handle(request("GET", "/api/search")))).toEqual({ status: 400, body: { error: "Pass ?q=<words>.", code: "bad_request" } });
		expect((await read(await router.handle(request("GET", "/api/search?q=hi")))).body).toEqual({ q: "hi" });
	});

	it("lists its routes", () => {
		expect(router.list()).toContain("GET /api/things/:id");
	});
});
