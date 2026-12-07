// Request-level protections that SvelteKit's config can't express per route.
import { isIPv6 } from 'node:net';

/**
 * Content types a browser form can submit cross-site without a CORS preflight,
 * plus SvelteKit's own binary form encoding — the same list SvelteKit's
 * built-in CSRF check guards.
 */
const FORM_CONTENT_TYPES = [
	'application/x-www-form-urlencoded',
	'multipart/form-data',
	'text/plain',
	'application/x-sveltekit-formdata'
];

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Paths that accept form-encoded POSTs from other origins. The OAuth token
 * endpoint must: RFC 6749 requires `application/x-www-form-urlencoded`, and
 * the callers are servers (e.g. Claude's connector backend) that send no
 * Origin header. It authenticates with the one-time code + PKCE verifier or a
 * refresh token, never with cookies, so a forged cross-site post gains nothing.
 */
export const CROSS_SITE_FORM_PATHS = new Set(['/oauth/token']);

function isFormContentType(request: Request): boolean {
	const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
	return FORM_CONTENT_TYPES.includes(type);
}

/**
 * True for a form submission from another origin that must be refused.
 *
 * SvelteKit's built-in check can't exempt a single path, so vite.config.ts
 * turns it off (`csrf.trustedOrigins: ['*']`) and hooks.server.ts runs this
 * instead. It mirrors SvelteKit 2's rule — a form-type body on an unsafe method
 * whose Origin header is missing or foreign — except for
 * {@link CROSS_SITE_FORM_PATHS}. SvelteKit 3 also refuses bodies with no
 * Content-Type (or `text/ping`); Yield's cookie-authenticated endpoints all
 * read a form or JSON body ({@link isJsonRequest}), so that gap isn't reachable.
 */
export function isForbiddenCrossSiteForm(request: Request, url: URL): boolean {
	if (!UNSAFE_METHODS.has(request.method)) return false;
	if (!isFormContentType(request)) return false;
	if (CROSS_SITE_FORM_PATHS.has(url.pathname)) return false;
	return request.headers.get('origin') !== url.origin;
}

/**
 * True when the request body is declared as JSON. Cookie-authenticated JSON
 * endpoints must check this before `request.json()`: that parses any body,
 * and a POST with no Content-Type (e.g. a Blob body) is a CORS "simple"
 * request that neither this module's form check nor SvelteKit's covers. A
 * cross-site page can't send `application/json` without a preflight, which
 * fails because these endpoints send no CORS headers.
 */
export function isJsonRequest(request: Request): boolean {
	const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
	return type === 'application/json';
}

/**
 * The key a client is rate-limited under: its IP address, with IPv6 grouped
 * by /64 (one subscriber's allocation, which they can rotate through freely)
 * and IPv4-mapped IPv6 reduced to plain IPv4. `getClientAddress` throws when
 * ADDRESS_HEADER is set but the request lacks it (it bypassed the proxy);
 * those requests share the 'unknown' key.
 */
export function rateLimitKey(getClientAddress: () => string): string {
	let address: string;
	try {
		address = getClientAddress();
	} catch {
		return 'unknown';
	}
	const bare = address.split('%', 1)[0]; // drop an IPv6 zone id
	if (!isIPv6(bare)) return address;
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
	if (mapped) return mapped[1];
	const [head, tail = ''] = bare.split('::');
	const groups = (part: string) => (part ? part.split(':') : []);
	const width = (parts: string[]) => parts.reduce((n, p) => n + (p.includes('.') ? 2 : 1), 0);
	const headGroups = groups(head);
	const tailGroups = bare.includes('::') ? groups(tail) : [];
	const zeros = Array(Math.max(0, 8 - width(headGroups) - width(tailGroups))).fill('0');
	const full = [...headGroups, ...zeros, ...tailGroups];
	return full.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

/**
 * CSP for an uploaded image served from Yield's own origin (logo, favicon).
 * These may be SVG, which can carry script: opened directly rather than via
 * `<img>`, the sandbox stops it running as Yield. PocketBase sends the same
 * policy with its own file responses; the proxy routes must restate it.
 */
export const UPLOADED_IMAGE_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

/** Response headers for an uploaded image proxied from PocketBase. */
export function uploadedImageHeaders(contentType: string | null, cacheControl: string): Record<string, string> {
	return {
		'Content-Type': contentType || 'image/png',
		'Content-Security-Policy': UPLOADED_IMAGE_CSP,
		'X-Content-Type-Options': 'nosniff',
		'Cache-Control': cacheControl
	};
}

/**
 * True for a path that starts with `//`. No Yield route needs one, and
 * SvelteKit 2's enhanced forms can turn such a path into a protocol-relative
 * (off-site) URL (GHSA-pfhg-q3qv-9q6r), so the hook refuses them outright.
 */
export function isProtocolRelativePath(url: URL): boolean {
	return url.pathname.startsWith('//');
}

/**
 * CORS headers for the endpoints MCP clients call directly: /mcp, the OAuth
 * register/token endpoints and the discovery documents. They authenticate with
 * bearer tokens, PKCE or client credentials — never cookies — so allowing any
 * origin lets browser-based clients connect without exposing the signed-in UI.
 */
const CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
	'Access-Control-Allow-Headers':
		'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Last-Event-ID',
	'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version',
	'Access-Control-Max-Age': '86400'
};

/** `response` with the CORS headers added (copied, since some Responses have immutable headers). */
export function withCors(response: Response): Response {
	const copy = new Response(response.body, response);
	for (const [name, value] of Object.entries(CORS_HEADERS)) copy.headers.set(name, value);
	return copy;
}

/** The answer to a CORS preflight request. */
export function corsPreflight(): Response {
	return new Response(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * A CSP source expression for the place an OAuth redirect URI points to:
 * its origin for http(s) (`https://claude.ai`), or its scheme for a native
 * app's private-use URI (`cursor:`). Null when the URI can't be parsed.
 */
export function cspSourceFor(redirectUri: string): string | null {
	let url: URL;
	try {
		url = new URL(redirectUri);
	} catch {
		return null;
	}
	if (url.protocol === 'http:' || url.protocol === 'https:') {
		// Only plain hosts: the parser accepts `*` and `;`, which would widen or
		// split the policy this source is inserted into.
		return /^(?:[a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/.test(url.hostname) ? url.origin : null;
	}
	return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) ? url.protocol : null;
}

/**
 * Adds `source` to the `form-action` directive of a CSP header value.
 *
 * The OAuth consent form posts to Yield, which answers with a redirect to the
 * client's redirect URI. Browsers apply `form-action` to every hop of a form
 * submission's redirect chain, so with the app-wide `form-action 'self'` that
 * final hop would be blocked. Only the consent page's response is widened,
 * and only to the redirect URI of an already-validated client.
 */
export function allowFormActionSource(csp: string, source: string): string {
	const directives = csp.split(';').map((d) => d.trim()).filter(Boolean);
	const index = directives.findIndex((d) => d.split(/\s+/)[0].toLowerCase() === 'form-action');
	if (index === -1) return csp; // no restriction to widen
	if (directives[index].split(/\s+/).slice(1).includes(source)) return csp;
	directives[index] = `${directives[index]} ${source}`;
	return directives.join('; ');
}
