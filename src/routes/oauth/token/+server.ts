// OAuth token endpoint: trades an authorization code (with its PKCE verifier)
// or a refresh token for an access + refresh token pair. Callers are servers
// posting form-encoded bodies without an Origin header, which is why this path
// is exempt from the cross-site form check in hooks.server.ts.
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getPb } from '$lib/pb.server.js';
import { OAuthFlowError, exchangeToken, readClientCredentials } from '$lib/oauth.server.js';
import { corsPreflight, withCors } from '$lib/security.server.js';

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

/** The request parameters. RFC 6749 mandates a form body; JSON is accepted for lenient clients. */
async function readParams(request: Request): Promise<URLSearchParams | null> {
	const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
	if (type === 'application/x-www-form-urlencoded') return new URLSearchParams(await request.text());
	if (type === 'application/json') {
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
		return new URLSearchParams(
			Object.entries(body as Record<string, unknown>)
				.filter(([, v]) => typeof v === 'string' || typeof v === 'number')
				.map(([k, v]) => [k, String(v)])
		);
	}
	return null;
}

export const POST: RequestHandler = async ({ request, url }) => {
	const params = await readParams(request);
	try {
		if (!params) throw new OAuthFlowError('invalid_request', 'Send the parameters as application/x-www-form-urlencoded.');
		const credentials = readClientCredentials(request.headers.get('authorization'), params);
		const tokens = await exchangeToken(await getPb(), params, credentials, url.origin);
		return withCors(json(tokens, { headers: NO_STORE }));
	} catch (e) {
		if (!(e instanceof OAuthFlowError)) throw e;
		const headers: Record<string, string> = { ...NO_STORE };
		if (e.status === 401 && request.headers.get('authorization')?.toLowerCase().startsWith('basic ')) {
			headers['WWW-Authenticate'] = 'Basic realm="yield"';
		}
		return withCors(json(e.toJSON(), { status: e.status, headers }));
	}
};

export const OPTIONS: RequestHandler = () => corsPreflight();
