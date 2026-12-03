import { describe, it, expect } from 'vitest';
import {
	CROSS_SITE_FORM_PATHS,
	allowFormActionSource,
	corsPreflight,
	cspSourceFor,
	isForbiddenCrossSiteForm,
	withCors
} from '../security.server.js';

const APP = 'https://yield.example.com';

function req(path: string, init: { method?: string; type?: string; origin?: string } = {}) {
	const headers = new Headers();
	if (init.type) headers.set('content-type', init.type);
	if (init.origin) headers.set('origin', init.origin);
	const url = new URL(path, APP);
	return { request: new Request(url, { method: init.method ?? 'POST', headers }), url };
}

// ── isForbiddenCrossSiteForm ─────────────────────────────────────────────────

describe('isForbiddenCrossSiteForm', () => {
	it('allows same-origin form posts', () => {
		const { request, url } = req('/clients?/create', { type: 'application/x-www-form-urlencoded', origin: APP });
		expect(isForbiddenCrossSiteForm(request, url)).toBe(false);
	});

	it.each([
		'application/x-www-form-urlencoded',
		'multipart/form-data; boundary=abc',
		'text/plain;charset=UTF-8',
		'application/x-sveltekit-formdata'
	])('blocks a cross-site %s post', (type) => {
		const { request, url } = req('/settings/system?/setPassword', { type, origin: 'https://evil.example' });
		expect(isForbiddenCrossSiteForm(request, url)).toBe(true);
	});

	it('blocks form posts with no Origin header', () => {
		const { request, url } = req('/invoices/new', { type: 'application/x-www-form-urlencoded' });
		expect(isForbiddenCrossSiteForm(request, url)).toBe(true);
	});

	it.each(['PUT', 'PATCH', 'DELETE'])('covers %s as well as POST', (method) => {
		const { request, url } = req('/x', { method, type: 'text/plain', origin: 'https://evil.example' });
		expect(isForbiddenCrossSiteForm(request, url)).toBe(true);
	});

	it('ignores safe methods', () => {
		const { request, url } = req('/x', { method: 'GET', origin: 'https://evil.example' });
		expect(isForbiddenCrossSiteForm(request, url)).toBe(false);
	});

	it('ignores non-form bodies (JSON needs CORS preflight anyway)', () => {
		const { request, url } = req('/mcp', { type: 'application/json', origin: 'https://evil.example' });
		expect(isForbiddenCrossSiteForm(request, url)).toBe(false);
	});

	it('exempts the OAuth token endpoint, which servers post to without an Origin', () => {
		expect(CROSS_SITE_FORM_PATHS.has('/oauth/token')).toBe(true);
		const { request, url } = req('/oauth/token', { type: 'application/x-www-form-urlencoded' });
		expect(isForbiddenCrossSiteForm(request, url)).toBe(false);
	});

	it('does not exempt look-alike paths or the consent page', () => {
		for (const path of ['/oauth/token/x', '/oauth/authorize', '/oauth/tokens']) {
			const { request, url } = req(path, { type: 'application/x-www-form-urlencoded', origin: 'https://evil.example' });
			expect(isForbiddenCrossSiteForm(request, url)).toBe(true);
		}
	});
});

// ── CORS ─────────────────────────────────────────────────────────────────────

describe('withCors', () => {
	it('adds CORS headers and keeps status, body and existing headers', async () => {
		const res = withCors(
			new Response('{"a":1}', { status: 401, headers: { 'WWW-Authenticate': 'Bearer', 'content-type': 'application/json' } })
		);
		expect(res.status).toBe(401);
		expect(res.headers.get('access-control-allow-origin')).toBe('*');
		expect(res.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
		expect(res.headers.get('www-authenticate')).toBe('Bearer');
		expect(await res.text()).toBe('{"a":1}');
	});

	it('works on responses with immutable headers', () => {
		const res = withCors(Response.redirect('https://example.com/', 302));
		expect(res.headers.get('access-control-allow-origin')).toBe('*');
		expect(res.headers.get('location')).toBe('https://example.com/');
	});
});

describe('corsPreflight', () => {
	it('answers 204 allowing the MCP headers', () => {
		const res = corsPreflight();
		expect(res.status).toBe(204);
		expect(res.headers.get('access-control-allow-headers')).toMatch(/Authorization/);
		expect(res.headers.get('access-control-allow-headers')).toMatch(/Mcp-Protocol-Version/);
		expect(res.headers.get('access-control-allow-methods')).toMatch(/DELETE/);
	});
});

// ── CSP helpers ──────────────────────────────────────────────────────────────

describe('cspSourceFor', () => {
	it('uses the origin for web redirect URIs', () => {
		expect(cspSourceFor('https://claude.ai/api/mcp/auth_callback')).toBe('https://claude.ai');
		expect(cspSourceFor('http://localhost:53682/callback?x=1')).toBe('http://localhost:53682');
	});

	it('uses the scheme for app-specific redirect URIs', () => {
		expect(cspSourceFor('com.example.app:/oauth')).toBe('com.example.app:');
		expect(cspSourceFor('cursor://anysphere.cursor-mcp/oauth/callback')).toBe('cursor:');
	});

	it('returns null for unparseable URIs', () => {
		expect(cspSourceFor('not a url')).toBeNull();
		expect(cspSourceFor('')).toBeNull();
	});
});

describe('allowFormActionSource', () => {
	const csp = "default-src 'self'; form-action 'self'; frame-ancestors 'none'";

	it('appends the source to form-action only', () => {
		expect(allowFormActionSource(csp, 'https://claude.ai')).toBe(
			"default-src 'self'; form-action 'self' https://claude.ai; frame-ancestors 'none'"
		);
	});

	it('does not duplicate a source already allowed', () => {
		const once = allowFormActionSource(csp, 'https://claude.ai');
		expect(allowFormActionSource(once, 'https://claude.ai')).toBe(once);
	});

	it('leaves a policy without form-action alone (nothing to widen)', () => {
		expect(allowFormActionSource("default-src 'self'", 'https://claude.ai')).toBe("default-src 'self'");
	});

	it('matches the directive name case-insensitively and tolerates a trailing semicolon', () => {
		expect(allowFormActionSource("FORM-ACTION 'self';", 'cursor:')).toBe("FORM-ACTION 'self' cursor:");
	});
});
