import { describe, expect, it } from "bun:test";
import { type Lookups, steadyFetch } from "../src/net/fetch.ts";

/** Requests on a network whose DNS never answers for a missing IPv6 address (src/net/fetch.ts). */
type Sent = { url: string; host: string | null; init: (RequestInit & { tls?: { serverName?: string } }) | undefined };

function setup(lookups: Partial<Lookups>, answer: (sent: Sent) => Response = () => new Response("ok")) {
	const sent: Sent[] = [];
	const asked = { v6: 0, v4: 0 };
	const never = () => new Promise<never>(() => {});
	const fetch = steadyFetch(
		async (input, init) => {
			const one = { url: String(input instanceof Request ? input.url : input), host: new Headers(init?.headers).get("host"), init: init as Sent["init"] };
			sent.push(one);
			return answer(one);
		},
		{ v6: (host) => (asked.v6++, (lookups.v6 ?? never)(host)), v4: (host) => (asked.v4++, (lookups.v4 ?? (async () => "192.0.2.7"))(host)) },
		20,
	);
	return { fetch, sent, asked };
}

describe("steadyFetch", () => {
	it("leaves requests alone when lookups answer, and asks once per host", async () => {
		const { fetch, sent, asked } = setup({ v6: async () => [] });
		await fetch("https://a.example/x", { headers: { q: "1" } });
		await fetch("https://a.example/y");
		expect(sent.map((one) => [one.url, one.host])).toEqual([["https://a.example/x", null], ["https://a.example/y", null]]);
		expect(asked).toEqual({ v6: 1, v4: 1 });
	});

	it("goes to the IPv4 address when the IPv6 answer stalls, still as that host", async () => {
		const { fetch, sent, asked } = setup({});
		const response = await fetch("https://a.example:8443/x?y=1", { method: "POST", body: "b", headers: { authorization: "Bearer t" } });
		expect(await response.text()).toBe("ok");
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ url: "https://192.0.2.7:8443/x?y=1", host: "a.example:8443", init: { method: "POST", body: "b", keepalive: false, tls: { serverName: "a.example" } } });
		expect(new Headers(sent[0]?.init?.headers).get("authorization")).toBe("Bearer t");
		await Promise.all([fetch("https://a.example:8443/2"), fetch("https://a.example:8443/3")]);
		expect(asked).toEqual({ v6: 1, v4: 1 });
	});

	it("follows redirects from the real URL, and hands them over when asked to", async () => {
		const moved = (one: Sent) => (one.url.includes("192.0.2.7") ? new Response(null, { status: 302, headers: { location: "/next" } }) : new Response("next"));
		const { fetch, sent } = setup({}, moved);
		expect(await (await fetch("https://a.example/")).text()).toBe("next");
		expect(sent.map((one) => one.url)).toEqual(["https://192.0.2.7/", "https://a.example/"]);
		expect((await fetch("https://a.example/", { redirect: "manual" })).status).toBe(302);
	});

	it("leaves addresses, localhost, plain http, and hosts that can't be found to fetch", async () => {
		const { fetch, sent, asked } = setup({ v4: async () => Promise.reject(new Error("ENOTFOUND")) });
		for (const url of ["https://192.0.2.1/", "https://[2001:db8::1]/", "https://localhost/", "http://a.example/", "https://nowhere.example/"]) await fetch(url);
		expect(sent.map((one) => one.url)).toEqual(["https://192.0.2.1/", "https://[2001:db8::1]/", "https://localhost/", "http://a.example/", "https://nowhere.example/"]);
		// What couldn't be found out isn't remembered.
		await fetch("https://nowhere.example/");
		expect(asked).toEqual({ v6: 2, v4: 2 });
	});

	it("asks for IPv4 without waiting for the stall, so many hosts at once don't queue", async () => {
		const order: string[] = [];
		const { fetch } = setup({ v6: () => (order.push("v6"), new Promise(() => {})), v4: async () => (order.push("v4"), "192.0.2.7") });
		await fetch("https://a.example/");
		expect(order).toEqual(["v4", "v6"]);
	});

	it("looks the address up again after a request to it fails, and stops when the caller gives up", async () => {
		const { fetch, asked } = setup({}, () => { throw new Error("refused"); });
		await expect(fetch("https://a.example/")).rejects.toThrow("refused");
		await expect(fetch("https://a.example/")).rejects.toThrow("refused");
		expect(asked.v4).toBe(2);
		await expect(fetch("https://b.example/", { signal: AbortSignal.timeout(1) })).rejects.toThrow();
	});
});
