// OAuth consent page. Sits behind the normal login (hooks.server.ts), so only
// someone with the app password can connect an assistant. The request's query
// parameters are re-validated on submit; nothing from the form body is trusted
// except the decision and the "allow changes" choice.
//
// The form is a plain (non-enhanced) POST so the browser follows the redirect
// back to the app itself; load() widens this page's CSP form-action to allow it.
//
// load() never redirects, not even to report an error to a registered app:
// anyone can register a client, so an automatic redirect would let a crafted
// link bounce a signed-in owner to any site or app handler (RFC 9700 §4.11.2).
// Errors are shown here, with a button that posts to the action to go back.
import { fail, redirect } from '@sveltejs/kit';
import { getPb } from '#lib/pb.server.js';
import {
	approveAuthorization,
	cleanClientName,
	denyAuthorization,
	isRecognisedRedirectUri,
	requestsWriteScope,
	validateAuthorizeRequest
} from '#lib/oauth.server.js';
import { cspSourceFor } from '#lib/security.server.js';

/** What to tell the person about where approval sends them. */
function destination(redirectUri: string): string {
	const url = new URL(redirectUri);
	return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : `the ${url.protocol.slice(0, -1)} app`;
}

export async function load({ url, locals }) {
	const result = await validateAuthorizeRequest(await getPb(), url.searchParams, url.origin);
	if (!result.ok) {
		if (result.redirect) locals.formActionSource = cspSourceFor(result.redirect);
		return {
			error: result.message,
			clientName: '',
			destination: '',
			recognised: false,
			canRequestWrite: false,
			// Where "Return to the app" goes; null when the app can't be trusted with the error.
			returnTo: result.redirect ? destination(result.redirect) : null
		};
	}

	locals.formActionSource = cspSourceFor(result.request.redirectUri);
	return {
		error: null,
		// Cleaned again here for apps registered before names were cleaned.
		clientName: cleanClientName(result.request.client.client_name) || 'Unnamed app',
		destination: destination(result.request.redirectUri),
		recognised: isRecognisedRedirectUri(result.request.redirectUri),
		canRequestWrite: requestsWriteScope(result.request.scope),
		returnTo: null
	};
}

export const actions = {
	// Both redirects go to the connecting app's redirect URI, which is external by
	// design (often a custom scheme for desktop clients). validateAuthorizeRequest
	// has already matched it against the URIs the client registered.
	default: async ({ request, url }) => {
		const result = await validateAuthorizeRequest(await getPb(), url.searchParams, url.origin);
		if (!result.ok) {
			if (result.redirect) redirect(303, result.redirect, { external: true });
			return fail(400, { error: result.message });
		}

		const form = await request.formData();
		const target =
			form.get('decision') === 'allow'
				? approveAuthorization(result.request, url.origin, form.get('allow_write') === 'on')
				: denyAuthorization(result.request, url.origin);
		redirect(303, target, { external: true });
	}
};
