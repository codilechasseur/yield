// OAuth consent page. Sits behind the normal login (hooks.server.ts), so only
// someone with the app password can connect an assistant. The request's query
// parameters are re-validated on submit; nothing from the form body is trusted
// except the decision and the "allow changes" choice.
//
// The form is a plain (non-enhanced) POST so the browser follows the redirect
// back to the app itself; load() widens this page's CSP form-action to allow it.
import { fail, redirect } from '@sveltejs/kit';
import { getPb } from '$lib/pb.server.js';
import {
	approveAuthorization,
	denyAuthorization,
	requestsWriteScope,
	validateAuthorizeRequest
} from '$lib/oauth.server.js';
import { cspSourceFor } from '$lib/security.server.js';

/** What to tell the person about where approval sends them. */
function destination(redirectUri: string): string {
	const url = new URL(redirectUri);
	return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : `the ${url.protocol.slice(0, -1)} app`;
}

export async function load({ url, locals }) {
	const result = await validateAuthorizeRequest(await getPb(), url.searchParams, url.origin);
	if (!result.ok) {
		if (result.redirect) redirect(302, result.redirect);
		return { error: result.message, clientName: '', destination: '', canRequestWrite: false };
	}

	locals.formActionSource = cspSourceFor(result.request.redirectUri);
	return {
		error: null,
		clientName: result.request.client.client_name,
		destination: destination(result.request.redirectUri),
		canRequestWrite: requestsWriteScope(result.request.scope)
	};
}

export const actions = {
	default: async ({ request, url }) => {
		const result = await validateAuthorizeRequest(await getPb(), url.searchParams, url.origin);
		if (!result.ok) {
			if (result.redirect) redirect(303, result.redirect);
			return fail(400, { error: result.message });
		}

		const form = await request.formData();
		const target =
			form.get('decision') === 'allow'
				? approveAuthorization(result.request, url.origin, form.get('allow_write') === 'on')
				: denyAuthorization(result.request, url.origin);
		redirect(303, target);
	}
};
