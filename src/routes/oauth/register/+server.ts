// RFC 7591 dynamic client registration: how Claude and other MCP clients get a
// client_id. Open by design (approving access still needs the app password),
// so it's rate-limited per IP and capped in total.
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getPb } from '#lib/pb.server.js';
import { OAuthFlowError, allowClientRegistration, registerClient } from '#lib/oauth.server.js';
import { corsPreflight, rateLimitKey, withCors } from '#lib/security.server.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

export const POST: RequestHandler = async ({ request, getClientAddress }) => {
	if (!allowClientRegistration(rateLimitKey(getClientAddress))) {
		return withCors(
			json(
				{ error: 'temporarily_unavailable', error_description: 'Too many registrations. Try again later.' },
				{ status: 429, headers: { ...NO_STORE, 'Retry-After': '3600' } }
			)
		);
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		body = null;
	}

	try {
		const registration = await registerClient(await getPb(), body);
		return withCors(json(registration, { status: 201, headers: NO_STORE }));
	} catch (e) {
		if (e instanceof OAuthFlowError) return withCors(json(e.toJSON(), { status: e.status, headers: NO_STORE }));
		throw e;
	}
};

export const OPTIONS: RequestHandler = () => corsPreflight();
