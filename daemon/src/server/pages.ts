/**
 * The few web pages the daemon serves during an OAuth sign-in: before the provider (where you are
 * going and what is asked), while the code is redeemed, and after. Plain HTML and CSS, no scripts;
 * light and dark follow the system. They only ever show the server name, hosts, and scopes.
 */

export const escapeHtml = (text: string) =>
	text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const LOGO = `<svg viewBox="0 0 64 64" width="28" height="28" aria-hidden="true"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3373f2"/><stop offset="1" stop-color="#6b40d9"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="url(#g)"/><rect x="24" y="11" width="5" height="13" rx="2.5" fill="#fff"/><rect x="35" y="11" width="5" height="13" rx="2.5" fill="#fff"/><path d="M18 24h28v8a14 14 0 0 1-28 0z" fill="#fff"/><rect x="29" y="43" width="6" height="11" rx="3" fill="#fff"/></svg>`;

const CSS = `
:root { color-scheme: light dark; --bg: #f5f5f7; --card: #fff; --text: #1d1d1f; --muted: #6e6e73; --fill: rgba(0,0,0,.04); --line: rgba(0,0,0,.08); --accent: #007aff; --accent-hover: #0068d9; --ok: #34c759; --bad: #ff3b30; --chip: rgba(0,122,255,.1); --chip-text: #0062cc; --shadow: 0 0 0 1px rgba(0,0,0,.05), 0 1px 2px rgba(0,0,0,.04), 0 16px 40px -12px rgba(0,0,0,.14); --ease-out: cubic-bezier(.23, 1, .32, 1); }
@media (prefers-color-scheme: dark) { :root { --bg: #111112; --card: #1c1c1e; --text: #f5f5f7; --muted: #98989d; --fill: rgba(255,255,255,.06); --line: rgba(255,255,255,.1); --accent: #0a84ff; --accent-hover: #3d9bff; --ok: #30d158; --bad: #ff453a; --chip: rgba(10,132,255,.2); --chip-text: #70b1ff; --shadow: 0 0 0 1px rgba(255,255,255,.08), 0 16px 40px -12px rgba(0,0,0,.6); } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 15px/1.47 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
main { width: min(420px, calc(100vw - 32px)); padding: 24px 0; }
.brand { display: flex; align-items: center; gap: 8px; justify-content: center; margin-bottom: 18px; font-size: 14px; font-weight: 600; color: var(--muted); }
.card { background: var(--card); border-radius: 18px; padding: 32px 28px 24px; box-shadow: var(--shadow); text-align: center; }
/* The first page of a sign-in rises into place once; later pages keep still. */
.card.enter { transition: opacity 360ms var(--ease-out), transform 360ms var(--ease-out); }
@starting-style { .card.enter { opacity: 0; transform: translateY(8px) scale(.985); } }
.icon { width: 64px; height: 64px; border-radius: 15px; margin: 0 auto 16px; display: grid; place-items: center; font-size: 28px; font-weight: 700; color: #fff; background: linear-gradient(135deg, #3373f2, #6b40d9); overflow: hidden; }
.icon img { width: 100%; height: 100%; object-fit: contain; background: #fff; }
.icon.has-img { box-shadow: 0 0 0 1px var(--line); }
.icon.ok, .icon.bad { border-radius: 50%; }
.icon.ok { background: var(--ok); animation: pop 320ms var(--ease-out) both; }
.icon.ok path { stroke-dasharray: 1; stroke-dashoffset: 1; animation: draw 360ms var(--ease-out) 140ms forwards; }
.icon.bad { background: var(--bad); }
@keyframes pop { from { opacity: 0; transform: scale(.85); } }
@keyframes draw { to { stroke-dashoffset: 0; } }
h1 { font-size: 24px; line-height: 1.2; font-weight: 700; letter-spacing: -.02em; margin: 0 0 8px; text-wrap: balance; }
p { margin: 0 0 14px; color: var(--muted); text-wrap: pretty; }
code { font: 13px ui-monospace, "SF Mono", Menlo, monospace; background: var(--fill); padding: 1px 5px; border-radius: 5px; }
.dest { text-align: left; background: var(--fill); border-radius: 12px; padding: 12px 14px; margin: 20px 0; }
.dest .label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
.dest .host { font: 600 17px ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: -.01em; margin-top: 2px; overflow-wrap: anywhere; }
.dest .sub { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.chip { background: var(--chip); color: var(--chip-text); border-radius: 999px; padding: 2px 10px; font-size: 13px; font-weight: 500; }
.note { text-align: left; font-size: 13px; color: var(--muted); background: var(--fill); border-radius: 10px; padding: 10px 12px; margin: 0 0 12px; }
.actions { display: flex; flex-direction: column; gap: 6px; margin-top: 22px; }
.button { display: block; border-radius: 12px; padding: 12px 16px; font-weight: 600; text-decoration: none; transition: transform 160ms var(--ease-out), background-color 150ms ease, color 150ms ease; -webkit-tap-highlight-color: transparent; }
.button:active { transform: scale(.97); }
.button:focus-visible { outline: 3px solid color-mix(in srgb, var(--accent) 45%, transparent); outline-offset: 2px; }
.primary { background: var(--accent); color: #fff; }
.secondary { color: var(--muted); }
@media (hover: hover) and (pointer: fine) { .primary:hover { background: var(--accent-hover); } .secondary:hover { color: var(--text); } }
/* Apple's spinner: twelve spokes stepping round. The server sets the phase on each reload. */
.spinner { width: 64px; height: 64px; margin: 0 auto 16px; display: grid; place-items: center; }
.spinner i { width: 30px; height: 30px; border-radius: 50%; background: conic-gradient(from 15deg, transparent, var(--muted)); -webkit-mask: repeating-conic-gradient(from -6deg, #000 0 12deg, transparent 12deg 30deg), radial-gradient(farthest-side, transparent 48%, #000 50%); -webkit-mask-composite: source-in; mask-composite: intersect; animation: spin 1s steps(12) infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
footer { text-align: center; font-size: 12px; color: var(--muted); margin-top: 18px; }
@media (prefers-reduced-motion: reduce) {
	.card.enter { transition: opacity 200ms ease; transform: none; }
	@starting-style { .card.enter { transform: none; } }
	.icon.ok { animation: fade 200ms ease both; }
	.icon.ok path { animation: none; stroke-dashoffset: 0; }
	.button { transition: background-color 150ms ease, color 150ms ease; }
	.button:active { transform: none; }
}
@keyframes fade { from { opacity: 0; } }
@media (prefers-contrast: more) { .card { box-shadow: 0 0 0 2px var(--text); } .dest, .note { box-shadow: inset 0 0 0 1px var(--muted); } .secondary { color: var(--text); } }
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
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${escapeHtml(title)} · Plugboard</title><style>${CSS}</style></head><body><main><div class="brand">${LOGO}Plugboard</div><div class="card${options.enter ? " enter" : ""}">${body}</div><footer>Plugboard runs on this Mac and keeps your sign-ins in your keychain.</footer></main></body></html>`;
	return new Response(html, { status: options.status ?? 200, headers: HEADERS });
}

function serverIcon(name: string, iconDataUri?: string, kind?: "ok" | "bad"): string {
	if (kind === "ok") return `<div class="icon ok"><svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="M5.5 12.5l4.25 4.25L18.5 8" pathLength="1" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></div>`;
	if (kind === "bad") return `<div class="icon bad"><svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="M12 6.5v7" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><circle cx="12" cy="17.5" r="1.5" fill="#fff"/></svg></div>`;
	if (iconDataUri) return `<div class="icon has-img"><img alt="" src="${escapeHtml(iconDataUri)}"></div>`;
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
	return layout(`Sign in to ${input.server}`, body, { enter: true });
}

/**
 * While the code is redeemed: refreshes itself until the result page is ready. The spinner sits
 * where the result's icon will appear, and starts each reload at the phase the clock says, so the
 * once-a-second refresh never makes it jump.
 */
export function finishingPage(server: string, doneUrl: string, now = Date.now()): Response {
	const body = `
		<div class="spinner" role="progressbar" aria-label="Finishing"><i style="animation-delay:-${now % 1000}ms"></i></div>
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
