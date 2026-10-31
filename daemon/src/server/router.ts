/**
 * The control API's router: a table of method and path to handler, and one way to fail.
 *
 * Every error is JSON `{ "error": "<a sentence for people>", "code": "<for programs>" }` with a
 * fitting status. The app and the CLI show `error` as it is; `code` lets them tell cases apart
 * without parsing words. Handlers throw `ApiError` for failures they expect; anything else is a 500
 * with code "internal", logged with its stack. An unknown path is a 404, a known path with the wrong
 * method a 405 with an `Allow` header, and a malformed JSON body a 400.
 */

export type ErrorCode = "bad_request" | "invalid_json" | "unauthorized" | "not_found" | "method_not_allowed" | "internal";

export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: ErrorCode,
		message: string,
	) {
		super(message);
		this.name = "ApiError";
	}

	static badRequest(message: string): ApiError {
		return new ApiError(400, "bad_request", message);
	}

	static notFound(message: string): ApiError {
		return new ApiError(404, "not_found", message);
	}
}

export function errorResponse(status: number, code: ErrorCode, message: string, headers?: Record<string, string>): Response {
	return Response.json({ error: message, code }, { status, ...(headers ? { headers } : {}) });
}

export interface RouteRequest {
	request: Request;
	url: URL;
	/** Path parameters (`:name` in the pattern), already percent-decoded. */
	params: Record<string, string>;
}

/** A Response as is, or any other value as 200 JSON. */
export type Handler = (input: RouteRequest) => unknown;

interface Route {
	method: string;
	path: string;
	pattern: RegExp;
	keys: string[];
	handler: Handler;
}

export class Router {
	private routes: Route[] = [];

	get(path: string, handler: Handler): this {
		return this.add("GET", path, handler);
	}

	post(path: string, handler: Handler): this {
		return this.add("POST", path, handler);
	}

	/** `/api/approvals/:id`: each `:name` matches one path segment. */
	add(method: string, path: string, handler: Handler): this {
		const keys: string[] = [];
		const source = path
			.split("/")
			.map((part) => {
				if (!part.startsWith(":")) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				keys.push(part.slice(1));
				return "([^/]+)";
			})
			.join("/");
		this.routes.push({ method, path, pattern: new RegExp(`^${source}$`), keys, handler });
		return this;
	}

	/** Every route, as METHOD path, for docs and tests. */
	list(): string[] {
		return this.routes.map((route) => `${route.method} ${route.path}`);
	}

	async handle(request: Request, url: URL = new URL(request.url)): Promise<Response> {
		const matching = this.routes.filter((route) => route.pattern.test(url.pathname));
		if (matching.length === 0) return errorResponse(404, "not_found", `There is no ${url.pathname} in Plugboard's API.`);
		const route = matching.find((candidate) => candidate.method === request.method);
		if (!route) {
			const allowed = [...new Set(matching.map((candidate) => candidate.method))].join(", ");
			return errorResponse(405, "method_not_allowed", `${url.pathname} takes ${allowed}, not ${request.method}.`, { allow: allowed });
		}
		const values = route.pattern.exec(url.pathname)?.slice(1) ?? [];
		const params: Record<string, string> = {};
		route.keys.forEach((key, index) => {
			const raw = values[index] ?? "";
			try {
				params[key] = decodeURIComponent(raw);
			} catch {
				params[key] = raw;
			}
		});
		try {
			const result = await route.handler({ request, url, params });
			return result instanceof Response ? result : Response.json(result ?? null);
		} catch (error) {
			if (error instanceof ApiError) return errorResponse(error.status, error.code, error.message);
			console.error(`[api] ${request.method} ${route.path} failed:`, error);
			return errorResponse(500, "internal", error instanceof Error ? error.message : String(error));
		}
	}
}

/** A JSON object body. Empty is `{}`; anything else that isn't a JSON object is a 400. */
export async function jsonBody<T extends Record<string, unknown>>(request: Request): Promise<Partial<T>> {
	const text = await request.text();
	if (!text.trim()) return {};
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new ApiError(400, "invalid_json", "The request body isn't valid JSON.");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw ApiError.badRequest("The request body must be a JSON object.");
	return value as Partial<T>;
}

/** A required query parameter, or a 400 that names it. */
export function query(url: URL, name: string, example: string): string {
	const value = url.searchParams.get(name);
	if (!value) throw ApiError.badRequest(`Pass ?${name}=${example}.`);
	return value;
}
