// The MCP endpoint AI assistants connect to (Streamable HTTP). Requests carry
// an OAuth bearer token from /oauth/token; hooks.server.ts lets this path skip
// the cookie login. Both 2026-07-28 and 2025-era clients are served, statelessly.
import {
	OAuthError,
	OAuthErrorCode,
	createMcpHandler,
	getOAuthProtectedResourceMetadataUrl,
	requireBearerAuth
} from '@modelcontextprotocol/server';
import type { RequestHandler } from './$types';
import { getPb } from '$lib/pb.server.js';
import { SCOPE_READ, mcpResourceUrl, verifyAccessToken } from '$lib/oauth.server.js';
import { createYieldMcpServer } from '$lib/mcp.server.js';
import { corsPreflight, withCors } from '$lib/security.server.js';
import { pushServerError } from '$lib/server-error-log.server.js';

const handler = createMcpHandler(
	({ authInfo, requestInfo }) =>
		createYieldMcpServer({
			origin: requestInfo ? new URL(requestInfo.url).origin : '',
			scopes: authInfo?.scopes ?? []
		}),
	{ onerror: (e) => pushServerError(`MCP: ${e.message}`, e.stack, '/mcp') }
);

const verifier = {
	async verifyAccessToken(token: string) {
		const info = await verifyAccessToken(await getPb(), token);
		if (!info) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The access token is invalid or has expired.');
		if (!info.scopes.includes(SCOPE_READ)) {
			throw new OAuthError(OAuthErrorCode.InsufficientScope, 'The access token does not grant yield:read.');
		}
		return {
			token,
			clientId: info.clientId,
			scopes: info.scopes,
			expiresAt: info.expiresAt,
			resource: new URL(info.resource)
		};
	}
};

const handle: RequestHandler = async ({ request, url }) => {
	const resource = new URL(mcpResourceUrl(url.origin));
	// No requiredScopes: they'd go into the 401 challenge as scope="yield:read",
	// and MCP clients request exactly the challenge's scope — so they'd never
	// offer write access. Without it they request scopes_supported from the
	// resource metadata, and the verifier above checks yield:read.
	const auth = await requireBearerAuth({
		verifier,
		resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
		expectedResource: resource
	})(request);
	if (auth instanceof Response) return withCors(auth);
	return withCors(await handler.fetch(request, { authInfo: auth }));
};

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
export const OPTIONS: RequestHandler = () => corsPreflight();
