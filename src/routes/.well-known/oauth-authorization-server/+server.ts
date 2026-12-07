// RFC 8414 authorization server metadata, for MCP clients discovering how to sign in.
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { authorizationServerMetadata } from '#lib/oauth.server.js';
import { corsPreflight, withCors } from '#lib/security.server.js';

export const GET: RequestHandler = ({ url }) => withCors(json(authorizationServerMetadata(url.origin)));
export const OPTIONS: RequestHandler = () => corsPreflight();
