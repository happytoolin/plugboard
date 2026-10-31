/**
 * The few web pages the daemon serves during an OAuth sign-in: before the provider (where you are
 * going and what is asked), while the code is redeemed, and after. Plain HTML and CSS, no scripts;
 * light and dark follow the system. They only ever show the server name, hosts, and scopes.
 */

export const escapeHtml = (text: string) =>
	text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

// One column, neutral colors, no gradients. The only color is green or red on the result pages.
const CSS = `
:root { color-scheme: light dark; --bg: #fff; --text: #111; --muted: #6b6b6b; --line: #e8e8e8; --fill: #f5f5f5; --button: #111; --button-text: #fff; --button-hover: #333; --ok: #1a8f4c; --bad: #d4352b; --ease-out: cubic-bezier(.23, 1, .32, 1); }
@media (prefers-color-scheme: dark) { :root { --bg: #0c0c0c; --text: #ededed; --muted: #8f8f8f; --line: #262626; --fill: #171717; --button: #ededed; --button-text: #0c0c0c; --button-hover: #fff; --ok: #3fcf7f; --bad: #ff6a5f; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
main { width: min(360px, calc(100vw - 48px)); padding: 48px 0; }
.brand { font-size: 13px; font-weight: 600; color: var(--muted); margin-bottom: 36px; }
/* The first page fades in once; the pages after it keep still. */
main.enter { transition: opacity 300ms var(--ease-out), transform 300ms var(--ease-out); }
@starting-style { main.enter { opacity: 0; transform: translateY(4px); } }
.icon { width: 40px; height: 40px; border-radius: 10px; margin-bottom: 20px; display: grid; place-items: center; font-size: 17px; font-weight: 600; background: var(--fill); box-shadow: inset 0 0 0 1px var(--line); overflow: hidden; }
.icon img { width: 100%; height: 100%; object-fit: contain; background: #fff; }
.icon.ok, .icon.bad { border-radius: 50%; background: none; box-shadow: inset 0 0 0 1.5px currentColor; }
.icon.ok { color: var(--ok); } .icon.bad { color: var(--bad); }
.icon.ok path { stroke-dasharray: 1; stroke-dashoffset: 1; animation: draw 320ms var(--ease-out) 80ms forwards; }
@keyframes draw { to { stroke-dashoffset: 0; } }
h1 { font-size: 22px; line-height: 1.25; font-weight: 600; letter-spacing: -.02em; margin: 0 0 6px; text-wrap: balance; }
p { margin: 0 0 12px; color: var(--muted); }
p strong { color: var(--text); font-weight: 500; }
.access { margin: 20px 0 0; padding: 12px 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); font-size: 14px; }
.access span { color: var(--muted); }
.hint { font-size: 13px; margin: 16px 0 0; }
code { font: 13px ui-monospace, "SF Mono", Menlo, monospace; color: var(--text); }
.actions { display: flex; flex-direction: column; gap: 4px; margin-top: 28px; }
.button { display: block; text-align: center; border-radius: 8px; padding: 10px 16px; font-weight: 500; text-decoration: none; transition: transform 160ms var(--ease-out), background-color 150ms ease, color 150ms ease; -webkit-tap-highlight-color: transparent; }
.button:active { transform: scale(.98); }
.button:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
.primary { background: var(--button); color: var(--button-text); }
.secondary { color: var(--muted); }
@media (hover: hover) and (pointer: fine) { .primary:hover { background: var(--button-hover); } .secondary:hover { color: var(--text); } }
.spinner { width: 40px; height: 40px; margin-bottom: 20px; display: grid; place-items: center; }
.spinner i { width: 20px; height: 20px; border-radius: 50%; border: 2px solid var(--line); border-top-color: var(--text); animation: spin 700ms linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
	main.enter { transition: opacity 200ms ease; transform: none; }
	@starting-style { main.enter { transform: none; } }
	.icon.ok path { animation: none; stroke-dashoffset: 0; }
	.button:active { transform: none; }
}
@media (prefers-contrast: more) { :root { --muted: var(--text); --line: var(--text); } }
`;

/** No scripts, no outside resources, no framing, no referrer (the page URLs carry the flow id). */
const HEADERS = {
	"content-type": "text/html; charset=utf-8",
	"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	"referrer-policy": "no-referrer",
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
};

function layout(title: string, body: string, options: { refreshTo?: string; status?: number; enter?: boolean } = {}): Response {
	const refresh = options.refreshTo ? `<meta http-equiv="refresh" content="1;url=${escapeHtml(options.refreshTo)}">` : "";
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${escapeHtml(title)} · Plugboard</title><style>${CSS}</style></head><body><main${options.enter ? ` class="enter"` : ""}><div class="brand">Plugboard</div>${body}</main></body></html>`;
	return new Response(html, { status: options.status ?? 200, headers: HEADERS });
}

function serverIcon(name: string, iconDataUri?: string, kind?: "ok" | "bad"): string {
	if (kind === "ok") return `<div class="icon ok"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M5.5 12.5l4.25 4.25L18.5 8" pathLength="1" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>`;
	if (kind === "bad") return `<div class="icon bad"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 7v6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="17" r="1.3" fill="currentColor"/></svg></div>`;
	if (iconDataUri) return `<div class="icon"><img alt="" src="${escapeHtml(iconDataUri)}"></div>`;
	return `<div class="icon">${escapeHtml(name.slice(0, 1).toUpperCase())}</div>`;
}

const SCOPE_WORDS: Record<string, string> = {
	offline_access: "Stay signed in",
	openid: "Who you are",
	profile: "Your profile",
	email: "Your email address",
	read: "Read",
	write: "Write",
};

/** The scopes an authorization URL asks for, in words where they are standard. */
export function describeScopes(authorizationUrl: URL): string[] {
	const scope = authorizationUrl.searchParams.get("scope") ?? "";
	return scope
		.split(/\s+/)
		.filter(Boolean)
		.map((s) => SCOPE_WORDS[s] ?? s);
}

export interface StartPageInput {
	server: string;
	/** The user's note, which often says which account this is. */
	note?: string;
	authorizationUrl: URL;
	cancelUrl: string;
	iconDataUri?: string;
	/** Other servers for the same service: this sign-in is probably a second account. */
	otherAccounts?: string[];
}

/** Before the provider: where the button goes, and what Plugboard asks for. */
export function startPage(input: StartPageInput): Response {
	const host = escapeHtml(input.authorizationUrl.host);
	const scopes = describeScopes(input.authorizationUrl);
	const body = `
		${serverIcon(input.server, input.iconDataUri)}
		<h1>Sign in to ${escapeHtml(input.server)}</h1>
		${input.note ? `<p>${escapeHtml(input.note)}</p>` : ""}
		<p>You’ll sign in on <strong>${host}</strong>. Plugboard never sees your password.</p>
		${scopes.length ? `<div class="access"><span>Access: </span>${scopes.map(escapeHtml).join(", ")}</div>` : ""}
		${input.otherAccounts?.length ? `<p class="hint">You already use ${host} for ${input.otherAccounts.map(escapeHtml).join(", ")}. To connect another account, pick it there or sign out first.</p>` : ""}
		<div class="actions">
			<a class="button primary" href="${escapeHtml(input.authorizationUrl.href)}">Continue to ${host}</a>
			<a class="button secondary" href="${escapeHtml(input.cancelUrl)}">Cancel</a>
		</div>`;
	return layout(`Sign in to ${input.server}`, body, { enter: true });
}

/**
 * While the code is redeemed: refreshes itself until the result page is ready. The spinner sits
 * where the result's icon will appear, and starts each reload at the phase the clock says, so the
 * once-a-second refresh never makes it jump.
 */
export function finishingPage(server: string, doneUrl: string, now = Date.now()): Response {
	const body = `
		<div class="spinner" role="progressbar" aria-label="Finishing"><i style="animation-delay:-${now % 700}ms"></i></div>
		<h1>Finishing sign-in to ${escapeHtml(server)}</h1>
		<p>Saving your sign-in and loading its tools.</p>`;
	return layout(`Finishing sign-in to ${server}`, body, { refreshTo: doneUrl });
}

export function successPage(server: string, tools: number | undefined): Response {
	const body = `
		${serverIcon(server, undefined, "ok")}
		<h1>Signed in to ${escapeHtml(server)}</h1>
		<p>${tools !== undefined ? `${tools} tool${tools === 1 ? " is" : "s are"} ready for your agents.` : "Your agents can use it now."} You can close this tab.</p>
		<div class="actions"><a class="button primary" href="plugboard://servers/${encodeURIComponent(server)}">Open Plugboard</a></div>`;
	return layout(`Signed in to ${server}`, body);
}

export function failurePage(server: string | undefined, message: string, status = 400): Response {
	const body = `
		${serverIcon(server ?? "?", undefined, "bad")}
		<h1>${server ? `Sign-in to ${escapeHtml(server)} failed` : "Sign-in not found"}</h1>
		<p>${escapeHtml(message)}</p>
		<p>Try again from Plugboard${server ? `, or run <code>plug auth ${escapeHtml(server)}</code>` : ""}.</p>
		${server ? `<div class="actions"><a class="button primary" href="plugboard://servers/${encodeURIComponent(server)}">Open Plugboard</a></div>` : ""}`;
	return layout("Sign-in failed", body, { status });
}

export function cancelledPage(server: string): Response {
	const body = `
		${serverIcon(server)}
		<h1>Sign-in cancelled</h1>
		<p>Nothing was sent to ${escapeHtml(server)}. You can close this tab.</p>`;
	return layout("Sign-in cancelled", body);
}
