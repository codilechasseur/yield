// RFC 9728 protected resource metadata for the MCP endpoint. Served both at the
// root document and at the path-aware one (/.well-known/oauth-protected-resource/mcp)
// that /mcp's 401 challenge points to.
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { MCP_PATH, protectedResourceMetadata } from '$lib/oauth.server.js';
import { corsPreflight, withCors } from '$lib/security.server.js';

export const GET: RequestHandler = ({ params, url }) => {
	if (params.path !== '' && `/${params.path}` !== MCP_PATH) error(404, 'Not found');
	return withCors(json(protectedResourceMetadata(url.origin)));
};
export const OPTIONS: RequestHandler = () => corsPreflight();
