import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
	ACCESS_TOKEN_TTL_S,
	AUTH_CODE_TTL_MS,
	MAX_OAUTH_CLIENTS,
	OAuthFlowError,
	REFRESH_TOKEN_TTL_S,
	SCOPE_READ,
	SCOPE_WRITE,
	allowClientRegistration,
	approveAuthorization,
	authorizationServerMetadata,
	buildRedirectUrl,
	clearAuthorizationCodes,
	consumeAuthorizationCode,
	denyAuthorization,
	exchangeToken,
	findClient,
	grantedScopes,
	hashSecret,
	isAllowedRedirectUri,
	issueAuthorizationCode,
	isRecognisedRedirectUri,
	cleanClientName,
	removeUnusedClients,
	UNUSED_CLIENT_MAX_AGE_MS,
	listConnectedApps,
	mcpResourceUrl,
	pkceChallenge,
	protectedResourceMetadata,
	readClientCredentials,
	redirectUriMatches,
	registerClient,
	requestsWriteScope,
	resetClientRegistrationLimits,
	resolveResource,
	revokeAllConnectedApps,
	revokeConnectedApp,
	validateAuthorizeRequest,
	verifyAccessToken,
	verifyPkce,
	type AuthorizeRequest
} from '../oauth.server.js';
import { FakePocketBase } from './fake-pb.js';

const ORIGIN = 'https://yield.example.com';
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(43) + '-._~0123456789';
const T0 = Date.parse('2026-12-03T12:00:00Z');

let fake: FakePocketBase;

beforeEach(() => {
	fake = new FakePocketBase();
	clearAuthorizationCodes();
	resetClientRegistrationLimits();
});

afterEach(() => vi.restoreAllMocks());

function at(ms: number) {
	vi.spyOn(Date, 'now').mockReturnValue(ms);
}

async function expectFlowError(promise: Promise<unknown> | (() => unknown), code: string, status = 400) {
	let error: unknown;
	try {
		await (typeof promise === 'function' ? promise() : promise);
	} catch (e) {
		error = e;
	}
	expect(error).toBeInstanceOf(OAuthFlowError);
	expect((error as OAuthFlowError).code).toBe(code);
	expect((error as OAuthFlowError).status).toBe(status);
}

function authorizeParams(clientId: string, overrides: Record<string, string | null> = {}) {
	const params = new URLSearchParams({
		response_type: 'code',
		client_id: clientId,
		redirect_uri: REDIRECT,
		code_challenge: pkceChallenge(VERIFIER),
		code_challenge_method: 'S256',
		state: 'st-123',
		resource: RESOURCE,
		scope: `${SCOPE_READ} ${SCOPE_WRITE}`
	});
	for (const [k, v] of Object.entries(overrides)) {
		if (v === null) params.delete(k);
		else params.set(k, v);
	}
	return params;
}

/** Registers a client and runs the consent step; returns what the token request needs. */
async function authorize(opts: { method?: string; allowWrite?: boolean; params?: Record<string, string | null> } = {}) {
	const reg = await registerClient(fake.asPb(), {
		client_name: 'Claude',
		redirect_uris: [REDIRECT],
		token_endpoint_auth_method: opts.method ?? 'none'
	});
	const result = await validateAuthorizeRequest(fake.asPb(), authorizeParams(reg.client_id, opts.params), ORIGIN);
	if (!result.ok) throw new Error(result.message);
	const redirect = new URL(approveAuthorization(result.request, ORIGIN, opts.allowWrite ?? true));
	return { reg, code: redirect.searchParams.get('code')!, redirect };
}

function tokenForm(values: Record<string, string>) {
	return new URLSearchParams(values);
}

async function redeem(reg: { client_id: string; client_secret?: string }, code: string, extra: Record<string, string> = {}) {
	const form = tokenForm({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: REDIRECT, ...extra });
	return exchangeToken(fake.asPb(), form, { clientId: reg.client_id, clientSecret: reg.client_secret ?? null }, ORIGIN);
}

// ── Metadata ─────────────────────────────────────────────────────────────────

describe('discovery metadata', () => {
	it('describes the authorization server', () => {
		const meta = authorizationServerMetadata(ORIGIN);
		expect(meta.issuer).toBe(ORIGIN);
		expect(meta.authorization_endpoint).toBe(`${ORIGIN}/oauth/authorize`);
		expect(meta.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
		expect(meta.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
		expect(meta.code_challenge_methods_supported).toEqual(['S256']);
		expect(meta.token_endpoint_auth_methods_supported).toContain('none');
		expect(meta.authorization_response_iss_parameter_supported).toBe(true);
	});

	it('describes the MCP endpoint as the protected resource', () => {
		const meta = protectedResourceMetadata(ORIGIN);
		expect(meta.resource).toBe(RESOURCE);
		expect(mcpResourceUrl(ORIGIN)).toBe(RESOURCE);
		expect(meta.authorization_servers).toEqual([ORIGIN]);
		expect(meta.scopes_supported).toEqual([SCOPE_READ, SCOPE_WRITE]);
	});
});

// ── Resource and scopes ──────────────────────────────────────────────────────

describe('resolveResource', () => {
	it('defaults to the MCP endpoint when absent', () => {
		expect(resolveResource(null, ORIGIN)).toBe(RESOURCE);
		expect(resolveResource('', ORIGIN)).toBe(RESOURCE);
	});

	it('accepts the MCP URL and the bare origin, with or without a trailing slash', () => {
		for (const v of [RESOURCE, `${RESOURCE}/`, ORIGIN, `${ORIGIN}/`]) expect(resolveResource(v, ORIGIN)).toBe(RESOURCE);
	});

	it('rejects other servers, paths, queries, fragments and garbage', () => {
		for (const v of ['https://evil.example/mcp', `${ORIGIN}/api`, `${RESOURCE}?x=1`, `${RESOURCE}#x`, 'not a url', 'http://yield.example.com/mcp']) {
			expect(resolveResource(v, ORIGIN)).toBeNull();
		}
	});
});

describe('scopes', () => {
	it('treats a missing or unknown scope as asking for everything', () => {
		expect(requestsWriteScope(null)).toBe(true);
		expect(requestsWriteScope('')).toBe(true);
		expect(requestsWriteScope('openid profile')).toBe(true);
	});

	it('honours an explicit read-only request', () => {
		expect(requestsWriteScope(SCOPE_READ)).toBe(false);
		expect(requestsWriteScope(`${SCOPE_READ} ${SCOPE_WRITE}`)).toBe(true);
	});

	it('grants write only when asked for and allowed', () => {
		expect(grantedScopes(null, true)).toEqual([SCOPE_READ, SCOPE_WRITE]);
		expect(grantedScopes(null, false)).toEqual([SCOPE_READ]);
		expect(grantedScopes(SCOPE_READ, true)).toEqual([SCOPE_READ]);
	});
});

// ── PKCE ─────────────────────────────────────────────────────────────────────

describe('PKCE', () => {
	it('matches the RFC 7636 appendix B example', () => {
		expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
	});

	it('verifies a matching verifier', () => {
		expect(verifyPkce(VERIFIER, pkceChallenge(VERIFIER))).toBe(true);
	});

	it('rejects a wrong, short, long or malformed verifier', () => {
		const challenge = pkceChallenge(VERIFIER);
		expect(verifyPkce('w'.repeat(43), challenge)).toBe(false);
		expect(verifyPkce('short', pkceChallenge('short'))).toBe(false);
		expect(verifyPkce('a'.repeat(129), pkceChallenge('a'.repeat(129)))).toBe(false);
		expect(verifyPkce(`${'a'.repeat(43)}!`, pkceChallenge(`${'a'.repeat(43)}!`))).toBe(false);
		expect(verifyPkce(VERIFIER, '')).toBe(false);
	});
});

// ── Redirect URIs ────────────────────────────────────────────────────────────

describe('isAllowedRedirectUri', () => {
	it('allows https, loopback http and app schemes', () => {
		for (const uri of [REDIRECT, 'http://localhost:33418/callback', 'http://127.0.0.1/cb', 'http://[::1]:9/cb', 'cursor://anysphere/cb', 'com.example.app:/cb']) {
			expect(isAllowedRedirectUri(uri)).toBe(true);
		}
	});

	it('refuses plain http elsewhere, dangerous schemes, fragments, credentials and garbage', () => {
		for (const uri of [
			'http://example.com/cb',
			'javascript:alert(1)',
			'data:text/html,hi',
			'file:///etc/passwd',
			'vbscript:x',
			'about:blank',
			'blob:https://x/1',
			'https://claude.ai/cb#frag',
			'https://user:pw@claude.ai/cb',
			'not a url',
			''
		]) {
			expect(isAllowedRedirectUri(uri)).toBe(false);
		}
	});

	it('refuses Windows protocol handlers that launch local tools', () => {
		for (const uri of ['ms-msdt:/id PCWDiagnostic', 'search-ms:query=x', 'search:query=x', 'ms-officecmd:{}', 'ms-appinstaller:?source=x']) {
			expect(isAllowedRedirectUri(uri)).toBe(false);
		}
	});

	it('refuses https hosts with wildcard or punctuation the URL parser lets through', () => {
		for (const uri of ['https://*/cb', 'https://*.example.com/cb', 'https://a;b/cb', 'https://a,b/cb', "https://a'b/cb"]) {
			expect(isAllowedRedirectUri(uri)).toBe(false);
		}
		expect(isAllowedRedirectUri('https://xn--bcher-kva.example/cb')).toBe(true);
		expect(isAllowedRedirectUri('https://bücher.example/cb')).toBe(true); // parsed to punycode
		expect(isAllowedRedirectUri('https://[2001:db8::1]:8443/cb')).toBe(true);
	});
});

describe('isRecognisedRedirectUri', () => {
	it("recognises Claude's callbacks and loopback addresses", () => {
		expect(isRecognisedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
		expect(isRecognisedRedirectUri('https://claude.com/api/mcp/auth_callback')).toBe(true);
		expect(isRecognisedRedirectUri('http://localhost:53682/callback')).toBe(true);
		expect(isRecognisedRedirectUri('http://127.0.0.1/cb')).toBe(true);
	});

	it('does not recognise look-alikes or other paths on a known host', () => {
		for (const uri of [
			'https://claude.ai/redirect?to=evil',
			'https://claude.ai/api/mcp/auth_callback/x',
			'https://claude-ai.app/api/mcp/auth_callback',
			'https://localhost/cb',
			'cursor://anysphere/cb',
			'not a url'
		]) {
			expect(isRecognisedRedirectUri(uri)).toBe(false);
		}
	});
});

describe('cleanClientName', () => {
	it('removes control and bidi formatting characters and collapses whitespace', () => {
		expect(cleanClientName('  Claude\u202E  evil\u0000\n\tApp\u200B ')).toBe('Claude evil App');
	});

	it('caps the length and tolerates non-strings', () => {
		expect(cleanClientName('x'.repeat(300))).toHaveLength(100);
		expect(cleanClientName(42)).toBe('');
		expect(cleanClientName(undefined)).toBe('');
		expect(cleanClientName('\u202E\u200F')).toBe('');
	});
});

describe('redirectUriMatches', () => {
	it('matches registered URIs exactly', () => {
		expect(redirectUriMatches([REDIRECT], REDIRECT)).toBe(true);
		expect(redirectUriMatches([REDIRECT], `${REDIRECT}/x`)).toBe(false);
		expect(redirectUriMatches([REDIRECT], REDIRECT.toUpperCase())).toBe(false);
	});

	it('lets loopback redirects use any port (RFC 8252)', () => {
		expect(redirectUriMatches(['http://localhost:1/callback'], 'http://localhost:53682/callback')).toBe(true);
		expect(redirectUriMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:8080/callback')).toBe(true);
	});

	it('still requires the loopback host, path and query to match', () => {
		expect(redirectUriMatches(['http://localhost:1/callback'], 'http://127.0.0.1:2/callback')).toBe(false);
		expect(redirectUriMatches(['http://localhost:1/callback'], 'http://localhost:2/other')).toBe(false);
		expect(redirectUriMatches(['http://localhost:1/cb?a=1'], 'http://localhost:2/cb?a=2')).toBe(false);
	});

	it('does not extend port flexibility to https', () => {
		expect(redirectUriMatches(['https://localhost:1/cb'], 'https://localhost:2/cb')).toBe(false);
	});
});

describe('buildRedirectUrl', () => {
	it('adds parameters, skips nullish values and keeps the existing query', () => {
		const url = new URL(buildRedirectUrl('https://app.example/cb?keep=1', { code: 'a b', state: null, iss: undefined }));
		expect(url.searchParams.get('keep')).toBe('1');
		expect(url.searchParams.get('code')).toBe('a b');
		expect(url.searchParams.has('state')).toBe(false);
		expect(url.searchParams.has('iss')).toBe(false);
	});
});

// ── Registration ─────────────────────────────────────────────────────────────

describe('allowClientRegistration', () => {
	it('allows 20 registrations per IP per hour, then refuses', () => {
		at(T0);
		for (let i = 0; i < 20; i++) expect(allowClientRegistration('1.2.3.4')).toBe(true);
		expect(allowClientRegistration('1.2.3.4')).toBe(false);
		expect(allowClientRegistration('5.6.7.8')).toBe(true);
	});

	it('frees up once the window has passed', () => {
		at(T0);
		for (let i = 0; i < 20; i++) allowClientRegistration('1.2.3.4');
		at(T0 + 60 * 60 * 1000);
		expect(allowClientRegistration('1.2.3.4')).toBe(true);
	});

	it('frees up after the window even between sweeps', () => {
		at(T0);
		allowClientRegistration('9.9.9.9'); // sweeps now; the next sweep is a minute away
		for (let i = 0; i < 20; i++) allowClientRegistration('1.2.3.4');
		at(T0 + 60 * 60 * 1000 + 30_000);
		expect(allowClientRegistration('1.2.3.4')).toBe(true);
	});

	it('keeps tracking a busy address while a flood of new ones evicts the oldest', () => {
		at(T0);
		for (let i = 0; i < 20; i++) allowClientRegistration('1.2.3.4');
		for (let i = 0; i < 10_001; i++) allowClientRegistration(`10.0.${i >> 8}.${i & 255}`);
		// The flood pushed 1.2.3.4 out, so it starts afresh: bounded memory wins over history.
		expect(allowClientRegistration('1.2.3.4')).toBe(true);
	});
});

describe('registerClient', () => {
	it('issues a secret by default and stores only its hash', async () => {
		at(T0);
		const reg = await registerClient(fake.asPb(), { client_name: '  Claude  ', redirect_uris: [REDIRECT] });
		expect(reg.client_name).toBe('Claude');
		expect(reg.token_endpoint_auth_method).toBe('client_secret_basic');
		expect(reg.client_secret).toMatch(/^ycs_/);
		expect(reg.client_secret_expires_at).toBe(0);
		expect(reg.client_id_issued_at).toBe(T0 / 1000);
		expect(reg.grant_types).toEqual(['authorization_code', 'refresh_token']);

		const [stored] = fake.records('oauth_clients');
		expect(stored.id).toBe(reg.client_id);
		expect(stored.secret_hash).toBe(hashSecret(reg.client_secret!));
		expect(JSON.stringify(stored)).not.toContain(reg.client_secret);
	});

	it('issues no secret to public clients', async () => {
		const reg = await registerClient(fake.asPb(), { redirect_uris: ['http://localhost:1/cb'], token_endpoint_auth_method: 'none' });
		expect(reg.client_secret).toBeUndefined();
		expect(reg.client_name).toBe('Unnamed app');
		expect(fake.records('oauth_clients')[0].secret_hash).toBe('');
	});

	it('caps the client name length', async () => {
		const reg = await registerClient(fake.asPb(), { client_name: 'x'.repeat(300), redirect_uris: [REDIRECT] });
		expect(reg.client_name).toHaveLength(100);
	});

	it('strips bidi overrides from the name and falls back when nothing is left', async () => {
		expect((await registerClient(fake.asPb(), { client_name: 'Cla\u202Eude', redirect_uris: [REDIRECT] })).client_name).toBe('Claude');
		expect((await registerClient(fake.asPb(), { client_name: '\u202E', redirect_uris: [REDIRECT] })).client_name).toBe('Unnamed app');
	});

	it.each([
		['a non-object body', null],
		['an array body', []],
		['missing redirect_uris', { client_name: 'x' }],
		['empty redirect_uris', { redirect_uris: [] }],
		['too many redirect_uris', { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) }],
		['an unsafe redirect URI', { redirect_uris: ['javascript:alert(1)'] }],
		['plain http redirect URI', { redirect_uris: ['http://evil.example/cb'] }],
		['grant types without authorization_code', { redirect_uris: [REDIRECT], grant_types: ['client_credentials'] }],
		['response types without code', { redirect_uris: [REDIRECT], response_types: ['token'] }],
		['an unknown auth method', { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'private_key_jwt' }]
	])('rejects %s', async (_label, body) => {
		const error = await registerClient(fake.asPb(), body).catch((e) => e);
		expect(error).toBeInstanceOf(OAuthFlowError);
		expect(['invalid_client_metadata', 'invalid_redirect_uri']).toContain(error.code);
		expect(fake.records('oauth_clients')).toHaveLength(0);
	});

	const pbTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ');
	const fillClients = (createdAt: number) => {
		for (let i = 0; i < MAX_OAUTH_CLIENTS; i++) {
			fake.records('oauth_clients').push({ id: `c${String(i).padStart(14, '0')}`, created: pbTime(createdAt + i) });
		}
	};

	it('refuses new clients once the cap is reached by recent registrations', async () => {
		at(T0);
		fillClients(T0 - UNUSED_CLIENT_MAX_AGE_MS + 1000);
		await expectFlowError(registerClient(fake.asPb(), { redirect_uris: [REDIRECT] }), 'invalid_client_metadata');
		expect(fake.records('oauth_clients')).toHaveLength(MAX_OAUTH_CLIENTS);
	});

	it('makes room at the cap by removing the oldest abandoned client', async () => {
		at(T0);
		fillClients(T0 - 60 * 60 * 1000);
		const reg = await registerClient(fake.asPb(), { redirect_uris: [REDIRECT] });
		const ids = fake.records('oauth_clients').map((c) => c.id);
		expect(ids).toHaveLength(MAX_OAUTH_CLIENTS);
		expect(ids).not.toContain('c00000000000000');
		expect(ids).toContain(reg.client_id);
	});

	it('refuses at the cap when every old client is in use', async () => {
		at(T0);
		fillClients(T0 - 60 * 60 * 1000);
		for (const c of fake.records('oauth_clients')) {
			fake.records('oauth_grants').push({ id: `g${String(c.id).slice(1)}`, client: c.id });
		}
		await expectFlowError(registerClient(fake.asPb(), { redirect_uris: [REDIRECT] }), 'invalid_client_metadata');
	});
});

describe('removeUnusedClients', () => {
	const pbTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ');

	it('skips clients with a grant, a pending code or a recent registration', async () => {
		at(T0);
		const old = pbTime(T0 - 60 * 60 * 1000);
		fake.records('oauth_clients').push(
			{ id: 'cgranted0000001', created: old },
			{ id: 'cpending0000001', created: old },
			{ id: 'crecent00000001', created: pbTime(T0 - 1000) },
			{ id: 'cabandoned00001', created: pbTime(T0 - 30 * 60 * 1000) }
		);
		fake.records('oauth_grants').push({ id: 'g00000000000001', client: 'cgranted0000001' });
		issueAuthorizationCode({ clientId: 'cpending0000001', redirectUri: REDIRECT, codeChallenge: 'x', scope: SCOPE_READ, resource: RESOURCE });

		expect(await removeUnusedClients(fake.asPb(), 2)).toBe(false);
		expect(fake.records('oauth_clients').map((c) => c.id)).toEqual(['cgranted0000001', 'cpending0000001', 'crecent00000001']);
	});
});

describe('findClient', () => {
	it('finds a registered client', async () => {
		const reg = await registerClient(fake.asPb(), { redirect_uris: [REDIRECT] });
		expect((await findClient(fake.asPb(), reg.client_id))?.client_name).toBe('Unnamed app');
	});

	it('returns null for malformed or unknown ids without failing', async () => {
		expect(await findClient(fake.asPb(), null)).toBeNull();
		expect(await findClient(fake.asPb(), '../etc')).toBeNull();
		expect(await findClient(fake.asPb(), 'abcdefghijklmno')).toBeNull();
	});

	it('throws when PocketBase fails, rather than treating the client as unknown', async () => {
		fake.fail('oauth_clients', 'getOne');
		await expect(findClient(fake.asPb(), 'abcdefghijklmno')).rejects.toThrow('db down');
	});
});

// ── Authorization codes ──────────────────────────────────────────────────────

describe('authorization codes', () => {
	const data = { clientId: 'c', redirectUri: REDIRECT, codeChallenge: 'x', scope: SCOPE_READ, resource: RESOURCE };

	it('can be redeemed once', () => {
		const code = issueAuthorizationCode(data);
		expect(code).toMatch(/^yac_/);
		expect(consumeAuthorizationCode(code)).toEqual(data);
		expect(consumeAuthorizationCode(code)).toBeNull();
	});

	it('expire after five minutes', () => {
		at(T0);
		const code = issueAuthorizationCode(data);
		at(T0 + AUTH_CODE_TTL_MS);
		expect(consumeAuthorizationCode(code)).toBeNull();
	});

	it('are voided by clearAuthorizationCodes', () => {
		const code = issueAuthorizationCode(data);
		clearAuthorizationCodes();
		expect(consumeAuthorizationCode(code)).toBeNull();
	});

	it('reject unknown codes', () => {
		expect(consumeAuthorizationCode('yac_nope')).toBeNull();
	});
});

// ── Authorization endpoint ───────────────────────────────────────────────────

describe('validateAuthorizeRequest', () => {
	let clientId: string;
	beforeEach(async () => {
		clientId = (await registerClient(fake.asPb(), { client_name: 'Claude', redirect_uris: [REDIRECT] })).client_id;
	});

	it('accepts a well-formed request', async () => {
		const result = await validateAuthorizeRequest(fake.asPb(), authorizeParams(clientId), ORIGIN);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.request.client.client_name).toBe('Claude');
		expect(result.request).toMatchObject({ redirectUri: REDIRECT, state: 'st-123', resource: RESOURCE });
	});

	it('uses the only registered redirect URI when none is given', async () => {
		const result = await validateAuthorizeRequest(fake.asPb(), authorizeParams(clientId, { redirect_uri: null }), ORIGIN);
		expect(result.ok && result.request.redirectUri).toBe(REDIRECT);
	});

	it('shows, never redirects, errors about an unknown client', async () => {
		const result = await validateAuthorizeRequest(fake.asPb(), authorizeParams('zzzzzzzzzzzzzzz'), ORIGIN);
		expect(result).toMatchObject({ ok: false, redirect: null });
	});

	it('shows, never redirects, errors about an unregistered redirect URI', async () => {
		const result = await validateAuthorizeRequest(
			fake.asPb(),
			authorizeParams(clientId, { redirect_uri: 'https://evil.example/cb' }),
			ORIGIN
		);
		expect(result).toMatchObject({ ok: false, redirect: null });
	});

	it.each([
		['response_type', { response_type: 'token' }, 'unsupported_response_type'],
		['missing code_challenge', { code_challenge: null }, 'invalid_request'],
		['malformed code_challenge', { code_challenge: 'short' }, 'invalid_request'],
		['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
		['PKCE method omitted (defaults to plain)', { code_challenge_method: null }, 'invalid_request'],
		['foreign resource', { resource: 'https://evil.example/mcp' }, 'invalid_target']
	])('redirects %s errors back to the app with state and iss', async (_label, overrides, error) => {
		const result = await validateAuthorizeRequest(fake.asPb(), authorizeParams(clientId, overrides), ORIGIN);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		const url = new URL(result.redirect!);
		expect(url.origin + url.pathname).toBe(REDIRECT);
		expect(url.searchParams.get('error')).toBe(error);
		expect(url.searchParams.get('state')).toBe('st-123');
		expect(url.searchParams.get('iss')).toBe(ORIGIN);
	});
});

describe('approveAuthorization / denyAuthorization', () => {
	const request = {
		client: { id: 'abcdefghijklmno', client_name: 'Claude', redirect_uris: [REDIRECT], secret_hash: '', created: '', updated: '' },
		redirectUri: REDIRECT,
		state: 'xyz',
		codeChallenge: pkceChallenge(VERIFIER),
		scope: null,
		resource: RESOURCE
	} satisfies AuthorizeRequest;

	it('returns a code, state and issuer, recording the granted scopes', () => {
		const url = new URL(approveAuthorization(request, ORIGIN, false));
		expect(url.searchParams.get('state')).toBe('xyz');
		expect(url.searchParams.get('iss')).toBe(ORIGIN);
		expect(consumeAuthorizationCode(url.searchParams.get('code')!)?.scope).toBe(SCOPE_READ);
	});

	it('omits state when the client sent none', () => {
		const url = new URL(approveAuthorization({ ...request, state: null }, ORIGIN, true));
		expect(url.searchParams.has('state')).toBe(false);
	});

	it('reports a declined request as access_denied', () => {
		const url = new URL(denyAuthorization(request, ORIGIN));
		expect(url.searchParams.get('error')).toBe('access_denied');
		expect(url.searchParams.get('state')).toBe('xyz');
		expect(url.searchParams.has('code')).toBe(false);
	});
});

// ── Token endpoint ───────────────────────────────────────────────────────────

describe('readClientCredentials', () => {
	const basic = (s: string) => `Basic ${Buffer.from(s).toString('base64')}`;

	it('reads HTTP Basic credentials, form-decoding both parts', () => {
		expect(readClientCredentials(basic('abc:s%3Acret+x'), new URLSearchParams())).toEqual({
			clientId: 'abc',
			clientSecret: 's:cret x'
		});
	});

	it('falls back to the form body', () => {
		expect(readClientCredentials(null, new URLSearchParams({ client_id: 'abc', client_secret: 's' }))).toEqual({
			clientId: 'abc',
			clientSecret: 's'
		});
		expect(readClientCredentials('Bearer x', new URLSearchParams({ client_id: 'abc' }))).toEqual({
			clientId: 'abc',
			clientSecret: null
		});
	});

	it('rejects malformed Basic credentials and conflicting ids', async () => {
		await expectFlowError(() => readClientCredentials(basic('no-colon'), new URLSearchParams()), 'invalid_client', 401);
		await expectFlowError(() => readClientCredentials(basic(':secret'), new URLSearchParams()), 'invalid_client', 401);
		await expectFlowError(() => readClientCredentials(basic('a:%E0%A4%A'), new URLSearchParams()), 'invalid_client', 401);
		await expectFlowError(
			() => readClientCredentials(basic('abc:s'), new URLSearchParams({ client_id: 'other' })),
			'invalid_client',
			401
		);
	});
});

describe('exchangeToken — authorization code', () => {
	it('issues tokens and stores only their hashes', async () => {
		at(T0);
		const { reg, code } = await authorize();
		const tokens = await redeem(reg, code);

		expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_S, scope: `${SCOPE_READ} ${SCOPE_WRITE}` });
		expect(tokens.access_token).toMatch(/^yat_/);
		expect(tokens.refresh_token).toMatch(/^yrt_/);

		const [grant] = fake.records('oauth_grants');
		expect(grant).toMatchObject({
			client: reg.client_id,
			resource: RESOURCE,
			access_hash: hashSecret(tokens.access_token),
			refresh_hash: hashSecret(tokens.refresh_token),
			access_expires_at: T0 / 1000 + ACCESS_TOKEN_TTL_S,
			refresh_expires_at: T0 / 1000 + REFRESH_TOKEN_TTL_S
		});
		expect(JSON.stringify(grant)).not.toContain(tokens.access_token);
	});

	it('grants read only when changes were not allowed', async () => {
		const { reg, code } = await authorize({ allowWrite: false });
		expect((await redeem(reg, code)).scope).toBe(SCOPE_READ);
	});

	it('requires the client secret for confidential clients', async () => {
		const { reg, code } = await authorize({ method: 'client_secret_post' });
		await expectFlowError(redeem({ client_id: reg.client_id }, code), 'invalid_client', 401);
		await expectFlowError(redeem({ ...reg, client_secret: 'ycs_wrong' }, code), 'invalid_client', 401);
		// The failed attempts didn't burn the code.
		expect((await redeem(reg, code)).access_token).toMatch(/^yat_/);
	});

	it('refuses a code twice', async () => {
		const { reg, code } = await authorize();
		await redeem(reg, code);
		await expectFlowError(redeem(reg, code), 'invalid_grant');
	});

	it('refuses a code issued to another client', async () => {
		const { code } = await authorize();
		const other = await registerClient(fake.asPb(), { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' });
		await expectFlowError(redeem(other, code), 'invalid_grant');
	});

	it('refuses a wrong PKCE verifier or redirect URI, burning the code', async () => {
		const first = await authorize();
		await expectFlowError(redeem(first.reg, first.code, { code_verifier: 'x'.repeat(43) }), 'invalid_grant');
		await expectFlowError(redeem(first.reg, first.code), 'invalid_grant');

		const second = await authorize();
		await expectFlowError(redeem(second.reg, second.code, { redirect_uri: 'https://claude.ai/other' }), 'invalid_grant');
	});

	it('refuses an expired code', async () => {
		at(T0);
		const { reg, code } = await authorize();
		at(T0 + AUTH_CODE_TTL_MS + 1);
		await expectFlowError(redeem(reg, code), 'invalid_grant');
	});

	it('checks the resource parameter', async () => {
		const { reg, code } = await authorize();
		await expectFlowError(redeem(reg, code, { resource: 'https://evil.example/mcp' }), 'invalid_target');
	});

	it('requires code and code_verifier', async () => {
		const { reg } = await authorize();
		const form = tokenForm({ grant_type: 'authorization_code' });
		await expectFlowError(exchangeToken(fake.asPb(), form, { clientId: reg.client_id, clientSecret: null }, ORIGIN), 'invalid_request');
	});

	it('rejects unsupported grant types and unknown clients', async () => {
		await expectFlowError(
			exchangeToken(fake.asPb(), tokenForm({ grant_type: 'password' }), { clientId: 'x', clientSecret: null }, ORIGIN),
			'unsupported_grant_type'
		);
		await expectFlowError(
			exchangeToken(fake.asPb(), tokenForm({ grant_type: 'authorization_code' }), { clientId: 'zzzzzzzzzzzzzzz', clientSecret: null }, ORIGIN),
			'invalid_client',
			401
		);
	});

	it('prunes grants whose refresh token has expired', async () => {
		at(T0);
		fake.records('oauth_grants').push({ id: 'oldgrant0000001', refresh_expires_at: T0 / 1000 - 1 });
		const { reg, code } = await authorize();
		await redeem(reg, code);
		expect(fake.records('oauth_grants').map((g) => g.id)).not.toContain('oldgrant0000001');
	});
});

describe('exchangeToken — refresh token', () => {
	async function connected(allowWrite = true) {
		at(T0);
		const { reg, code } = await authorize({ allowWrite });
		return { reg, tokens: await redeem(reg, code) };
	}

	const refresh = (clientId: string, token: string, extra: Record<string, string> = {}) =>
		exchangeToken(
			fake.asPb(),
			tokenForm({ grant_type: 'refresh_token', refresh_token: token, ...extra }),
			{ clientId, clientSecret: null },
			ORIGIN
		);

	it('rotates both tokens', async () => {
		const { reg, tokens } = await connected();
		at(T0 + 10_000);
		const next = await refresh(reg.client_id, tokens.refresh_token);

		expect(next.refresh_token).not.toBe(tokens.refresh_token);
		expect(next.scope).toBe(tokens.scope);
		await expectFlowError(refresh(reg.client_id, tokens.refresh_token), 'invalid_grant');
		expect(await verifyAccessToken(fake.asPb(), tokens.access_token)).toBeNull();
		expect(await verifyAccessToken(fake.asPb(), next.access_token)).not.toBeNull();
		expect(fake.records('oauth_grants')).toHaveLength(1);
	});

	it('allows narrowing but not widening the scope', async () => {
		const readOnly = await connected(false);
		await expectFlowError(refresh(readOnly.reg.client_id, readOnly.tokens.refresh_token, { scope: SCOPE_WRITE }), 'invalid_scope');

		const full = await connected(true);
		expect((await refresh(full.reg.client_id, full.tokens.refresh_token, { scope: SCOPE_READ })).scope).toBe(full.tokens.scope);
	});

	it('refuses another client, an unknown token or an expired one', async () => {
		const { reg, tokens } = await connected();
		const other = await registerClient(fake.asPb(), { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' });
		await expectFlowError(refresh(other.client_id, tokens.refresh_token), 'invalid_grant');
		await expectFlowError(refresh(reg.client_id, 'yrt_unknown'), 'invalid_grant');
		await expectFlowError(refresh(reg.client_id, tokens.access_token), 'invalid_grant');

		at(T0 + REFRESH_TOKEN_TTL_S * 1000);
		await expectFlowError(refresh(reg.client_id, tokens.refresh_token), 'invalid_grant');
	});

	it('requires refresh_token and checks the resource', async () => {
		const { reg, tokens } = await connected();
		await expectFlowError(
			exchangeToken(fake.asPb(), tokenForm({ grant_type: 'refresh_token' }), { clientId: reg.client_id, clientSecret: null }, ORIGIN),
			'invalid_request'
		);
		await expectFlowError(refresh(reg.client_id, tokens.refresh_token, { resource: `${ORIGIN}/other` }), 'invalid_target');
	});
});

// ── Access tokens ────────────────────────────────────────────────────────────

describe('verifyAccessToken', () => {
	async function connected() {
		at(T0);
		const { reg, code } = await authorize();
		return { reg, tokens: await redeem(reg, code) };
	}

	it('returns the grant for a live token', async () => {
		const { reg, tokens } = await connected();
		expect(await verifyAccessToken(fake.asPb(), tokens.access_token)).toEqual({
			grantId: fake.records('oauth_grants')[0].id,
			clientId: reg.client_id,
			scopes: [SCOPE_READ, SCOPE_WRITE],
			expiresAt: T0 / 1000 + ACCESS_TOKEN_TTL_S,
			resource: RESOURCE
		});
	});

	it('returns null for unknown, malformed and expired tokens', async () => {
		const { tokens } = await connected();
		expect(await verifyAccessToken(fake.asPb(), 'yat_unknown')).toBeNull();
		expect(await verifyAccessToken(fake.asPb(), tokens.refresh_token)).toBeNull();
		expect(await verifyAccessToken(fake.asPb(), '')).toBeNull();
		at(T0 + ACCESS_TOKEN_TTL_S * 1000);
		expect(await verifyAccessToken(fake.asPb(), tokens.access_token)).toBeNull();
	});

	it('records last use at most every five minutes', async () => {
		const { tokens } = await connected();
		const updates = () => fake.calls.filter((c) => c.collection === 'oauth_grants' && c.method === 'update').length;

		at(T0 + 60_000);
		await verifyAccessToken(fake.asPb(), tokens.access_token);
		expect(updates()).toBe(0);

		at(T0 + 5 * 60_000);
		await verifyAccessToken(fake.asPb(), tokens.access_token);
		expect(updates()).toBe(1);
		expect(fake.records('oauth_grants')[0].last_used_at).toBe(T0 / 1000 + 300);
	});

	it('still verifies when recording last use fails', async () => {
		const { tokens } = await connected();
		fake.fail('oauth_grants', 'update');
		at(T0 + 10 * 60_000);
		expect(await verifyAccessToken(fake.asPb(), tokens.access_token)).not.toBeNull();
	});

	it('throws when PocketBase is unreachable (so clients keep their tokens)', async () => {
		fake.fail('oauth_grants', 'getFirstListItem');
		await expect(verifyAccessToken(fake.asPb(), 'yat_whatever')).rejects.toThrow('db down');
	});
});

// ── Connected apps ───────────────────────────────────────────────────────────

describe('connected apps', () => {
	it('lists live connections without token material', async () => {
		at(T0);
		const { reg, code } = await authorize({ allowWrite: false });
		await redeem(reg, code);
		fake.records('oauth_grants').push({
			id: 'expiredgrant001',
			client: reg.client_id,
			scope: SCOPE_READ,
			refresh_expires_at: T0 / 1000 - 1,
			created: '2026-01-01 00:00:00.000Z'
		});

		const apps = await listConnectedApps(fake.asPb());
		expect(apps).toHaveLength(1);
		expect(apps[0]).toMatchObject({ name: 'Claude', canWrite: false, lastUsed: new Date(T0).toISOString() });
		expect(JSON.stringify(apps)).not.toMatch(/hash|yat_|yrt_/);
	});

	it('disconnecting one app revokes its tokens; repeating it is harmless', async () => {
		const { reg, code } = await authorize();
		const tokens = await redeem(reg, code);
		const [app] = await listConnectedApps(fake.asPb());

		await revokeConnectedApp(fake.asPb(), app.id);
		await revokeConnectedApp(fake.asPb(), app.id);
		expect(await verifyAccessToken(fake.asPb(), tokens.access_token)).toBeNull();
		await expectFlowError(
			exchangeToken(
				fake.asPb(),
				tokenForm({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }),
				{ clientId: reg.client_id, clientSecret: null },
				ORIGIN
			),
			'invalid_grant'
		);
	});

	it('revokeConnectedApp surfaces other failures', async () => {
		fake.fail('oauth_grants', 'delete');
		await expect(revokeConnectedApp(fake.asPb(), 'abcdefghijklmno')).rejects.toThrow('db down');
	});

	it('disconnecting all apps also voids codes awaiting exchange', async () => {
		const first = await authorize();
		await redeem(first.reg, first.code);
		const pending = await authorize();

		await revokeAllConnectedApps(fake.asPb());
		expect(fake.records('oauth_grants')).toHaveLength(0);
		await expectFlowError(redeem(pending.reg, pending.code), 'invalid_grant');
	});
});
