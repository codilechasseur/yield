// Request-level protections that SvelteKit's config can't express per route.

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
 * SvelteKit's built-in check (`csrf.checkOrigin`) can't exempt a single path,
 * so svelte.config.js turns it off and hooks.server.ts runs this instead. It
 * mirrors SvelteKit's rule exactly — a form-type body on an unsafe method
 * whose Origin header is missing or foreign — except for
 * {@link CROSS_SITE_FORM_PATHS}.
 */
export function isForbiddenCrossSiteForm(request: Request, url: URL): boolean {
	if (!UNSAFE_METHODS.has(request.method)) return false;
	if (!isFormContentType(request)) return false;
	if (CROSS_SITE_FORM_PATHS.has(url.pathname)) return false;
	return request.headers.get('origin') !== url.origin;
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
	if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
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
