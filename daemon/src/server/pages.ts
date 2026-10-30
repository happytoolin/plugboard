/**
 * The few web pages the daemon serves during an OAuth sign-in: before the provider (where you are
 * going and what is asked), while the code is redeemed, and after. Plain HTML and CSS, no scripts;
 * light and dark follow the system. They only ever show the server name, hosts, and scopes.
 */

export const escapeHtml = (text: string) =>
	text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const LOGO = `<svg viewBox="0 0 64 64" width="28" height="28" aria-hidden="true"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3373f2"/><stop offset="1" stop-color="#6b40d9"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="url(#g)"/><rect x="24" y="11" width="5" height="13" rx="2.5" fill="#fff"/><rect x="35" y="11" width="5" height="13" rx="2.5" fill="#fff"/><path d="M18 24h28v8a14 14 0 0 1-28 0z" fill="#fff"/><rect x="29" y="43" width="6" height="11" rx="3" fill="#fff"/></svg>`;

const CSS = `
:root { color-scheme: light dark; --bg: #f5f5f7; --card: #fff; --text: #1d1d1f; --muted: #6e6e73; --line: #e5e5ea; --accent: #3373f2; --ok: #28a745; --bad: #d93025; --chip: #eef2fe; --chip-text: #2c5bd6; }
@media (prefers-color-scheme: dark) { :root { --bg: #1c1c1e; --card: #2c2c2e; --text: #f5f5f7; --muted: #a1a1a6; --line: #3a3a3c; --accent: #5b8cff; --chip: #2f3550; --chip-text: #aec4ff; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
main { width: min(440px, calc(100vw - 32px)); }
.brand { display: flex; align-items: center; gap: 8px; justify-content: center; margin-bottom: 18px; font-weight: 600; color: var(--muted); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 28px; box-shadow: 0 10px 30px rgba(0,0,0,.08); text-align: center; }
.icon { width: 64px; height: 64px; border-radius: 16px; margin: 0 auto 14px; display: grid; place-items: center; font-size: 28px; font-weight: 700; color: #fff; background: linear-gradient(135deg, #3373f2, #6b40d9); overflow: hidden; }
.icon img { width: 100%; height: 100%; object-fit: contain; background: #fff; }
.icon.ok { background: var(--ok); } .icon.bad { background: var(--bad); }
h1 { font-size: 22px; margin: 0 0 6px; letter-spacing: -.01em; }
p { margin: 0 0 14px; color: var(--muted); }
.dest { text-align: left; border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; margin: 18px 0; }
.dest .label { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
.dest .host { font: 600 17px ui-monospace, "SF Mono", Menlo, monospace; margin-top: 2px; word-break: break-all; }
.dest .sub { font-size: 13px; color: var(--muted); word-break: break-all; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.chip { background: var(--chip); color: var(--chip-text); border-radius: 999px; padding: 2px 10px; font-size: 13px; }
.note { text-align: left; font-size: 13px; color: var(--muted); border-left: 3px solid var(--line); padding-left: 10px; margin: 0 0 16px; }
.actions { display: flex; flex-direction: column; gap: 8px; margin-top: 20px; }
.button { display: block; border-radius: 10px; padding: 11px 16px; font-weight: 600; text-decoration: none; }
.primary { background: var(--accent); color: #fff; }
.secondary { color: var(--muted); }
.spinner { width: 36px; height: 36px; margin: 6px auto 18px; border-radius: 50%; border: 3px solid var(--line); border-top-color: var(--accent); animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
footer { text-align: center; font-size: 12px; color: var(--muted); margin-top: 16px; }
`;

/** No scripts, no outside resources, no framing, no referrer (the page URLs carry the flow id). */
const HEADERS = {
	"content-type": "text/html; charset=utf-8",
	"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	"referrer-policy": "no-referrer",
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
};

function layout(title: string, body: string, options: { refreshTo?: string; status?: number } = {}): Response {
	const refresh = options.refreshTo ? `<meta http-equiv="refresh" content="1;url=${escapeHtml(options.refreshTo)}">` : "";
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${escapeHtml(title)} · Plugboard</title><style>${CSS}</style></head><body><main><div class="brand">${LOGO}Plugboard</div><div class="card">${body}</div><footer>Plugboard runs on this Mac and keeps your sign-ins in your keychain.</footer></main></body></html>`;
	return new Response(html, { status: options.status ?? 200, headers: HEADERS });
}

function serverIcon(name: string, iconDataUri?: string, kind?: "ok" | "bad"): string {
	if (kind === "ok") return `<div class="icon ok">✓</div>`;
	if (kind === "bad") return `<div class="icon bad">!</div>`;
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
	note?: string;
	readOnly: boolean;
	authorizationUrl: URL;
	cancelUrl: string;
	iconDataUri?: string;
	/** Other servers for the same service: this sign-in is probably a second account. */
	otherAccounts?: string[];
}

/** Before the provider: where the button goes, and what Plugboard asks for. */
export function startPage(input: StartPageInput): Response {
	const host = input.authorizationUrl.host;
	const scopes = describeScopes(input.authorizationUrl);
	const body = `
		${serverIcon(input.server, input.iconDataUri)}
		<h1>Sign in to ${escapeHtml(input.server)}</h1>
		<p>Plugboard connects to ${escapeHtml(input.server)} for your agents. You sign in on its own site; Plugboard never sees your password.</p>
		<div class="dest">
			<div class="label">You will continue to</div>
			<div class="host">${escapeHtml(host)}</div>
			<div class="sub">${escapeHtml(input.authorizationUrl.origin + input.authorizationUrl.pathname)}</div>
			${scopes.length ? `<div class="label" style="margin-top:10px">Plugboard asks for</div><div class="chips">${scopes.map((s) => `<span class="chip">${escapeHtml(s)}</span>`).join("")}</div>` : ""}
		</div>
		${input.otherAccounts?.length ? `<div class="note">You already use ${escapeHtml(host)} for ${input.otherAccounts.map(escapeHtml).join(", ")}. To connect a different account, choose it on ${escapeHtml(host)}, or sign out there first (a private window works too).</div>` : ""}
		${input.note ? `<div class="note">Your note for this server: ${escapeHtml(input.note)}</div>` : ""}
		${input.readOnly ? `<div class="note">Read-only in Plugboard: agents can only use the tools ${escapeHtml(input.server)} marks read-only, whatever access you grant.</div>` : ""}
		<p>After you approve, ${escapeHtml(host)} sends you back here to finish.</p>
		<div class="actions">
			<a class="button primary" href="${escapeHtml(input.authorizationUrl.href)}">Continue to ${escapeHtml(host)}</a>
			<a class="button secondary" href="${escapeHtml(input.cancelUrl)}">Cancel</a>
		</div>`;
	return layout(`Sign in to ${input.server}`, body);
}

/** While the code is redeemed: refreshes itself until the result page is ready. */
export function finishingPage(server: string, doneUrl: string): Response {
	const body = `
		<div class="spinner"></div>
		<h1>Finishing sign-in to ${escapeHtml(server)}</h1>
		<p>Saving your sign-in and loading ${escapeHtml(server)}’s tools. This takes a moment.</p>`;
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
		<p>Try again from the Plugboard app${server ? `, or run <code>plug auth ${escapeHtml(server)}</code>` : ""}.</p>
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
