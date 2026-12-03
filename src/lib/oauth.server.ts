/**
 * Yield's OAuth 2.1 authorization server, used only to let AI assistants
 * (Claude and other MCP clients) reach the MCP endpoint at /mcp.
 *
 * - Discovery: RFC 9728 protected-resource metadata and RFC 8414
 *   authorization-server metadata, served from /.well-known.
 * - Registration: RFC 7591 dynamic client registration at /oauth/register.
 * - Authorization: code flow with mandatory PKCE (S256). The consent page sits
 *   behind Yield's normal login, so approving a connection needs the app password.
 * - Tokens: opaque random strings. Only their SHA-256 hashes are stored (in
 *   `oauth_grants`), so a database leak doesn't hand out working tokens.
 *   Refresh tokens rotate on every use.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type PocketBase from 'pocketbase';
import type { ConnectedApp, OAuthClient, OAuthGrant } from '$lib/types.js';

// ── Constants ────────────────────────────────────────────────────────────────

export const MCP_PATH = '/mcp';

/** Read clients, invoices and payments. Always granted. */
export const SCOPE_READ = 'yield:read';
/** Create and change records and send email. Implies read. */
export const SCOPE_WRITE = 'yield:write';
export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE];

export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_S = 90 * 24 * 60 * 60;
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
/** last_used_at is only rewritten when it is older than this, to avoid a write per request. */
const LAST_USED_RESOLUTION_S = 5 * 60;

/** Registration is open by design (RFC 7591), so bound how much it can grow. */
export const MAX_OAUTH_CLIENTS = 200;
/** A registered client with no grants this old is abandoned and may be removed to make room. */
export const UNUSED_CLIENT_MAX_AGE_MS = 10 * 60 * 1000;
const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
const MAX_REGISTRATIONS_PER_WINDOW = 20;
/** Most addresses the registration limiter tracks; the oldest are dropped first. */
const MAX_REGISTRATION_KEYS = 10_000;

const ACCESS_PREFIX = 'yat_';
const REFRESH_PREFIX = 'yrt_';
const CODE_PREFIX = 'yac_';
const SECRET_PREFIX = 'ycs_';

const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;
type AuthMethod = (typeof AUTH_METHODS)[number];

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const FORBIDDEN_REDIRECT_SCHEMES = new Set([
	'javascript:',
	'data:',
	'file:',
	'vbscript:',
	'about:',
	'blob:',
	'filesystem:',
	// Windows protocol handlers abused to launch local tools from a link.
	'ms-msdt:',
	'search-ms:',
	'search:',
	'ms-officecmd:',
	'ms-appinstaller:',
	'ms-cxh:',
	'ms-cxh-full:'
]);
/**
 * A host as the URL parser leaves it: a DNS name (IDNs arrive as punycode) or
 * an IP literal. The parser also lets through `*`, `;`, `,` and quotes, which
 * no real app uses and which would be unsafe in the consent page's CSP.
 */
const PLAIN_HOST = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/;
/**
 * Exact callback URLs of assistants Yield recognises. The consent page marks
 * these (and loopback, used by desktop and command-line apps) as familiar, and
 * warns about anything else.
 */
const KNOWN_REDIRECT_URIS = new Set([
	'https://claude.ai/api/mcp/auth_callback',
	'https://claude.com/api/mcp/auth_callback'
]);
/** PocketBase record ids: 15 lowercase alphanumerics. */
const RECORD_ID = /^[a-z0-9]{15}$/;

/**
 * An OAuth error with its RFC 6749 / RFC 7591 code. `status` is the HTTP
 * status for the endpoint response; `toJSON()` gives the response body.
 */
export class OAuthFlowError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status = 400
	) {
		super(message);
		this.name = 'OAuthFlowError';
	}

	toJSON() {
		return { error: this.code, error_description: this.message };
	}
}

// ── Small helpers ────────────────────────────────────────────────────────────

const nowS = () => Math.floor(Date.now() / 1000);

function generateSecret(prefix: string): string {
	return prefix + randomBytes(32).toString('base64url');
}

/** SHA-256 hex of a token, code or secret — what gets stored and compared. */
export function hashSecret(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

function parseUrl(value: string): URL | null {
	try {
		return new URL(value);
	} catch {
		return null;
	}
}

function isNotFound(e: unknown): boolean {
	return (e as { status?: number })?.status === 404;
}

// ── Discovery metadata ───────────────────────────────────────────────────────

/** The MCP endpoint's canonical URL, which is also the RFC 8707 resource identifier. */
export function mcpResourceUrl(origin: string): string {
	return origin + MCP_PATH;
}

/** RFC 8414 authorization server metadata. The issuer is the app's origin. */
export function authorizationServerMetadata(origin: string) {
	return {
		issuer: origin,
		authorization_endpoint: `${origin}/oauth/authorize`,
		token_endpoint: `${origin}/oauth/token`,
		registration_endpoint: `${origin}/oauth/register`,
		response_types_supported: ['code'],
		response_modes_supported: ['query'],
		grant_types_supported: ['authorization_code', 'refresh_token'],
		code_challenge_methods_supported: ['S256'],
		token_endpoint_auth_methods_supported: [...AUTH_METHODS],
		scopes_supported: [...SUPPORTED_SCOPES],
		authorization_response_iss_parameter_supported: true
	};
}

/** RFC 9728 protected resource metadata for the MCP endpoint. */
export function protectedResourceMetadata(origin: string) {
	return {
		resource: mcpResourceUrl(origin),
		authorization_servers: [origin],
		scopes_supported: [...SUPPORTED_SCOPES],
		bearer_methods_supported: ['header'],
		resource_name: 'Yield'
	};
}

/**
 * The canonical resource for an RFC 8707 `resource` parameter, or null when it
 * names something other than this app's MCP endpoint. A missing parameter
 * means the MCP endpoint (older clients don't send one). The bare origin is
 * accepted too, since it identifies the same server.
 */
export function resolveResource(value: string | null | undefined, origin: string): string | null {
	const canonical = mcpResourceUrl(origin);
	if (!value) return canonical;
	const url = parseUrl(value);
	if (!url || url.hash || url.search) return null;
	if (url.origin !== new URL(origin).origin) return null;
	const path = url.pathname.replace(/\/+$/, '');
	return path === '' || path === MCP_PATH ? canonical : null;
}

// ── Scopes ───────────────────────────────────────────────────────────────────

/**
 * Whether a `scope` parameter asks for write access. A missing scope, or one
 * naming none of Yield's scopes, is treated as asking for everything.
 */
export function requestsWriteScope(scope: string | null | undefined): boolean {
	const asked = (scope ?? '').split(/\s+/).filter((s) => SUPPORTED_SCOPES.includes(s));
	return asked.length === 0 || asked.includes(SCOPE_WRITE);
}

/** The scopes to grant: read always, write when asked for and allowed on the consent page. */
export function grantedScopes(scope: string | null | undefined, allowWrite: boolean): string[] {
	return allowWrite && requestsWriteScope(scope) ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ];
}

// ── PKCE ─────────────────────────────────────────────────────────────────────

/** The S256 code challenge for a PKCE code verifier. */
export function pkceChallenge(verifier: string): string {
	return createHash('sha256').update(verifier).digest('base64url');
}

/** True when `verifier` is a well-formed RFC 7636 verifier matching `challenge`. */
export function verifyPkce(verifier: string, challenge: string): boolean {
	if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
	return safeEqual(pkceChallenge(verifier), challenge);
}

// ── Redirect URIs ────────────────────────────────────────────────────────────

/**
 * Whether a redirect URI may be registered: https anywhere, http only on a
 * loopback host (native apps such as Claude Code), or a native app's
 * private-use scheme. Script-capable and local-file schemes are refused.
 */
export function isAllowedRedirectUri(value: string): boolean {
	const url = parseUrl(value);
	if (!url || url.hash || url.username || url.password) return false;
	if (url.protocol === 'https:') return PLAIN_HOST.test(url.hostname);
	if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname);
	if (FORBIDDEN_REDIRECT_SCHEMES.has(url.protocol)) return false;
	return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/**
 * Whether a redirect URI belongs to a client Yield recognises: a known
 * assistant's exact callback, or a loopback address (an app on this device).
 */
export function isRecognisedRedirectUri(value: string): boolean {
	if (KNOWN_REDIRECT_URIS.has(value)) return true;
	const url = parseUrl(value);
	return !!url && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * A client's self-chosen name, made safe to show: control and invisible
 * formatting characters (including bidi overrides such as U+202E, which can
 * reorder the text around them) are removed and whitespace is collapsed.
 */
export function cleanClientName(value: unknown): string {
	if (typeof value !== 'string') return '';
	return value
		.replace(/\s+/g, ' ')
		.replace(/\p{C}/gu, '')
		.trim()
		.slice(0, 100);
}

/**
 * Whether a requested redirect URI matches one the client registered. Matching
 * is exact, except that loopback http URIs may use any port (RFC 8252 §7.3):
 * native apps pick a free port at sign-in time.
 */
export function redirectUriMatches(registered: string[], requested: string): boolean {
	if (registered.includes(requested)) return true;
	const req = parseUrl(requested);
	if (!req || req.protocol !== 'http:' || !LOOPBACK_HOSTS.has(req.hostname)) return false;
	return registered.some((r) => {
		const reg = parseUrl(r);
		return (
			!!reg &&
			reg.protocol === 'http:' &&
			reg.hostname === req.hostname &&
			reg.pathname === req.pathname &&
			reg.search === req.search
		);
	});
}

/** `redirectUri` with the given query parameters added (nullish values skipped). */
export function buildRedirectUrl(
	redirectUri: string,
	params: Record<string, string | null | undefined>
): string {
	const url = new URL(redirectUri);
	for (const [key, value] of Object.entries(params)) {
		if (value != null) url.searchParams.set(key, value);
	}
	return url.toString();
}

// ── Client registration ──────────────────────────────────────────────────────

const registrationLog = new Map<string, number[]>();
let registrationSweptAt = 0;

/**
 * Sliding-window rate limit for dynamic client registration, keyed by client
 * IP. Returns false once a key has registered too many clients in the window.
 * Stale keys are swept at most once a minute and the number of keys is
 * capped, so a flood of distinct addresses can't make each call slow.
 */
export function allowClientRegistration(key: string): boolean {
	const now = Date.now();
	if (now - registrationSweptAt >= 60_000) {
		registrationSweptAt = now;
		for (const [k, times] of registrationLog) {
			if (!times.some((t) => now - t < REGISTRATION_WINDOW_MS)) registrationLog.delete(k);
		}
	}
	const times = (registrationLog.get(key) ?? []).filter((t) => now - t < REGISTRATION_WINDOW_MS);
	if (times.length >= MAX_REGISTRATIONS_PER_WINDOW) return false;
	times.push(now);
	registrationLog.delete(key); // re-insert so Map order tracks recent use
	registrationLog.set(key, times);
	while (registrationLog.size > MAX_REGISTRATION_KEYS) {
		registrationLog.delete(registrationLog.keys().next().value!);
	}
	return true;
}

/** Forget the registration rate-limit history (tests). */
export function resetClientRegistrationLimits(): void {
	registrationLog.clear();
	registrationSweptAt = 0;
}

export interface ClientRegistrationResponse {
	client_id: string;
	client_id_issued_at: number;
	client_name: string;
	redirect_uris: string[];
	grant_types: string[];
	response_types: string[];
	token_endpoint_auth_method: AuthMethod;
	scope: string;
	client_secret?: string;
	client_secret_expires_at?: number;
}

/**
 * Deletes up to `count` abandoned clients: registered over
 * {@link UNUSED_CLIENT_MAX_AGE_MS} ago, with no grant and no pending code
 * (a registration nobody finished connecting). Oldest first. Without this,
 * anyone could fill the client cap and block new connections for good.
 * Returns whether `count` were removed.
 */
export async function removeUnusedClients(pb: PocketBase, count: number): Promise<boolean> {
	const cutoff = new Date(Date.now() - UNUSED_CLIENT_MAX_AGE_MS);
	const candidates = await pb.collection('oauth_clients').getList<{ id: string }>(1, Math.max(count, 1) + 20, {
		filter: pb.filter('created < {:cutoff}', { cutoff }),
		sort: 'created',
		fields: 'id'
	});
	const pendingClients = new Set([...pendingCodes.values()].map((c) => c.clientId));
	let removed = 0;
	for (const { id } of candidates.items) {
		if (removed >= count) break;
		if (pendingClients.has(id)) continue;
		const grants = await pb.collection('oauth_grants').getList(1, 1, {
			filter: pb.filter('client = {:id}', { id }),
			fields: 'id'
		});
		if (grants.totalItems > 0) continue;
		await pb.collection('oauth_clients').delete(id);
		removed++;
	}
	return removed >= count;
}

/**
 * Registers a client from RFC 7591 client metadata. Clients asking for a
 * secret-based auth method (the RFC default is `client_secret_basic`) get a
 * secret; `none` clients rely on PKCE alone. Throws {@link OAuthFlowError}.
 */
export async function registerClient(pb: PocketBase, body: unknown): Promise<ClientRegistrationResponse> {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new OAuthFlowError('invalid_client_metadata', 'Expected a JSON object of client metadata.');
	}
	const meta = body as Record<string, unknown>;

	const redirectUris = meta.redirect_uris;
	if (
		!Array.isArray(redirectUris) ||
		redirectUris.length === 0 ||
		redirectUris.length > 10 ||
		!redirectUris.every((u) => typeof u === 'string' && u.length <= 2000 && isAllowedRedirectUri(u))
	) {
		throw new OAuthFlowError(
			'invalid_redirect_uri',
			'redirect_uris must list 1–10 https URLs, loopback http URLs or app-specific scheme URIs.'
		);
	}

	const grantTypes = meta.grant_types ?? ['authorization_code'];
	if (!Array.isArray(grantTypes) || !grantTypes.includes('authorization_code')) {
		throw new OAuthFlowError('invalid_client_metadata', 'grant_types must include authorization_code.');
	}
	const responseTypes = meta.response_types ?? ['code'];
	if (!Array.isArray(responseTypes) || !responseTypes.includes('code')) {
		throw new OAuthFlowError('invalid_client_metadata', 'response_types must include code.');
	}

	const method = (meta.token_endpoint_auth_method ?? 'client_secret_basic') as AuthMethod;
	if (!AUTH_METHODS.includes(method)) {
		throw new OAuthFlowError(
			'invalid_client_metadata',
			`token_endpoint_auth_method must be one of: ${AUTH_METHODS.join(', ')}.`
		);
	}

	const name = cleanClientName(meta.client_name) || 'Unnamed app';

	const { totalItems } = await pb.collection('oauth_clients').getList(1, 1, { fields: 'id' });
	if (totalItems >= MAX_OAUTH_CLIENTS && !(await removeUnusedClients(pb, totalItems - MAX_OAUTH_CLIENTS + 1))) {
		throw new OAuthFlowError('invalid_client_metadata', 'Too many apps are registered with this Yield instance.');
	}

	const secret = method === 'none' ? '' : generateSecret(SECRET_PREFIX);
	const record = await pb.collection('oauth_clients').create<OAuthClient>({
		client_name: name,
		redirect_uris: redirectUris,
		secret_hash: secret ? hashSecret(secret) : ''
	});

	return {
		client_id: record.id,
		client_id_issued_at: nowS(),
		client_name: name,
		redirect_uris: redirectUris as string[],
		grant_types: ['authorization_code', 'refresh_token'],
		response_types: ['code'],
		token_endpoint_auth_method: method,
		scope: SUPPORTED_SCOPES.join(' '),
		...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {})
	};
}

/** A registered client, or null when no client has this id. Throws if PocketBase fails. */
export async function findClient(pb: PocketBase, clientId: string | null | undefined): Promise<OAuthClient | null> {
	if (!clientId || !RECORD_ID.test(clientId)) return null;
	try {
		return await pb.collection('oauth_clients').getOne<OAuthClient>(clientId);
	} catch (e) {
		if (isNotFound(e)) return null;
		throw e;
	}
}

// ── Authorization codes ──────────────────────────────────────────────────────
// In memory, like login sessions: a code lives for minutes and is used once,
// so losing pending codes on restart just means the user approves again.

interface PendingCode {
	clientId: string;
	redirectUri: string;
	codeChallenge: string;
	scope: string;
	resource: string;
	expiresAt: number;
}

const pendingCodes = new Map<string, PendingCode>();

/** Issues a single-use authorization code; only its hash is kept. */
export function issueAuthorizationCode(data: Omit<PendingCode, 'expiresAt'>): string {
	const now = Date.now();
	for (const [key, entry] of pendingCodes) if (entry.expiresAt <= now) pendingCodes.delete(key);
	const code = generateSecret(CODE_PREFIX);
	pendingCodes.set(hashSecret(code), { ...data, expiresAt: now + AUTH_CODE_TTL_MS });
	return code;
}

/** Redeems a code: returns its data once, or null if unknown, used or expired. */
export function consumeAuthorizationCode(code: string): Omit<PendingCode, 'expiresAt'> | null {
	const key = hashSecret(code);
	const entry = pendingCodes.get(key);
	pendingCodes.delete(key);
	if (!entry || Date.now() >= entry.expiresAt) return null;
	const { expiresAt: _expires, ...data } = entry;
	return data;
}

/** Invalidates every outstanding authorization code. */
export function clearAuthorizationCodes(): void {
	pendingCodes.clear();
}

// ── Authorization endpoint ───────────────────────────────────────────────────

export interface AuthorizeRequest {
	client: OAuthClient;
	redirectUri: string;
	state: string | null;
	codeChallenge: string;
	scope: string | null;
	resource: string;
}

/**
 * The outcome of checking an authorization request. Errors about the client
 * or redirect URI must be shown to the user, never redirected (RFC 6749
 * §4.1.2.1) — `redirect` is set only once the redirect URI is trusted.
 */
export type AuthorizeValidation =
	| { ok: true; request: AuthorizeRequest }
	| { ok: false; message: string; redirect: string | null };

export async function validateAuthorizeRequest(
	pb: PocketBase,
	params: URLSearchParams,
	origin: string
): Promise<AuthorizeValidation> {
	const client = await findClient(pb, params.get('client_id'));
	if (!client) {
		return { ok: false, redirect: null, message: 'This app isn’t registered with Yield. Start the connection again from the app.' };
	}

	const registered = Array.isArray(client.redirect_uris) ? client.redirect_uris : [];
	const requested = params.get('redirect_uri');
	const redirectUri = requested ?? (registered.length === 1 ? registered[0] : null);
	if (!redirectUri || !redirectUriMatches(registered, redirectUri)) {
		return { ok: false, redirect: null, message: 'The app sent a return address it didn’t register, so Yield won’t send you there.' };
	}

	const state = params.get('state');
	const fail = (error: string, message: string): AuthorizeValidation => ({
		ok: false,
		message,
		redirect: buildRedirectUrl(redirectUri, { error, error_description: message, state, iss: origin })
	});

	if (params.get('response_type') !== 'code') {
		return fail('unsupported_response_type', 'Only the authorization code flow is supported.');
	}
	const codeChallenge = params.get('code_challenge');
	if (!codeChallenge || !/^[A-Za-z0-9\-._~]{43,128}$/.test(codeChallenge)) {
		return fail('invalid_request', 'A PKCE code_challenge is required.');
	}
	if ((params.get('code_challenge_method') ?? 'plain') !== 'S256') {
		return fail('invalid_request', 'code_challenge_method must be S256.');
	}
	const resource = resolveResource(params.get('resource'), origin);
	if (!resource) {
		return fail('invalid_target', 'The requested resource is not this Yield instance.');
	}

	return {
		ok: true,
		request: { client, redirectUri, state, codeChallenge, scope: params.get('scope'), resource }
	};
}

/** Approves a validated request: issues a code and returns the client redirect URL. */
export function approveAuthorization(request: AuthorizeRequest, origin: string, allowWrite: boolean): string {
	const code = issueAuthorizationCode({
		clientId: request.client.id,
		redirectUri: request.redirectUri,
		codeChallenge: request.codeChallenge,
		scope: grantedScopes(request.scope, allowWrite).join(' '),
		resource: request.resource
	});
	return buildRedirectUrl(request.redirectUri, { code, state: request.state, iss: origin });
}

/** The client redirect URL for a declined request. */
export function denyAuthorization(request: AuthorizeRequest, origin: string): string {
	return buildRedirectUrl(request.redirectUri, {
		error: 'access_denied',
		error_description: 'The connection was declined in Yield.',
		state: request.state,
		iss: origin
	});
}

// ── Token endpoint ───────────────────────────────────────────────────────────

export interface TokenResponse {
	access_token: string;
	token_type: 'Bearer';
	expires_in: number;
	refresh_token: string;
	scope: string;
}

export interface ClientCredentials {
	clientId: string | null;
	clientSecret: string | null;
}

/**
 * Client credentials from HTTP Basic auth (RFC 6749 §2.3.1, form-encoded
 * id:secret) or from the form body. Throws when the two name different clients.
 */
export function readClientCredentials(authorization: string | null, form: URLSearchParams): ClientCredentials {
	const formId = form.get('client_id');
	if (authorization?.toLowerCase().startsWith('basic ')) {
		let decoded = '';
		try {
			decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8');
		} catch {
			/* falls through to the error below */
		}
		const sep = decoded.indexOf(':');
		if (sep < 1) throw new OAuthFlowError('invalid_client', 'Malformed Basic credentials.', 401);
		let id: string;
		let secret: string;
		try {
			id = decodeURIComponent(decoded.slice(0, sep).replace(/\+/g, ' '));
			secret = decodeURIComponent(decoded.slice(sep + 1).replace(/\+/g, ' '));
		} catch {
			throw new OAuthFlowError('invalid_client', 'Malformed Basic credentials.', 401);
		}
		if (formId && formId !== id) throw new OAuthFlowError('invalid_client', 'Conflicting client ids.', 401);
		return { clientId: id, clientSecret: secret };
	}
	return { clientId: formId, clientSecret: form.get('client_secret') };
}

async function authenticateClient(pb: PocketBase, creds: ClientCredentials): Promise<OAuthClient> {
	const client = await findClient(pb, creds.clientId);
	if (!client) throw new OAuthFlowError('invalid_client', 'Unknown client.', 401);
	if (client.secret_hash) {
		if (!creds.clientSecret || !safeEqual(hashSecret(creds.clientSecret), client.secret_hash)) {
			throw new OAuthFlowError('invalid_client', 'Client authentication failed.', 401);
		}
	}
	return client;
}

/**
 * Handles a token request (`authorization_code` or `refresh_token` grant).
 * `form` is the parsed request body. Throws {@link OAuthFlowError}.
 */
export async function exchangeToken(
	pb: PocketBase,
	form: URLSearchParams,
	creds: ClientCredentials,
	origin: string
): Promise<TokenResponse> {
	const grantType = form.get('grant_type');
	if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
		throw new OAuthFlowError('unsupported_grant_type', 'Supported grant types: authorization_code, refresh_token.');
	}
	const client = await authenticateClient(pb, creds);

	const resourceParam = form.get('resource');
	const resource = resourceParam === null ? null : resolveResource(resourceParam, origin);
	if (resourceParam !== null && !resource) {
		throw new OAuthFlowError('invalid_target', 'The requested resource is not this Yield instance.');
	}

	return grantType === 'authorization_code'
		? redeemCode(pb, client, form, resource)
		: refreshGrant(pb, client, form, resource);
}

async function redeemCode(
	pb: PocketBase,
	client: OAuthClient,
	form: URLSearchParams,
	resource: string | null
): Promise<TokenResponse> {
	const code = form.get('code');
	const verifier = form.get('code_verifier');
	if (!code || !verifier) throw new OAuthFlowError('invalid_request', 'code and code_verifier are required.');

	const pending = consumeAuthorizationCode(code);
	if (!pending || pending.clientId !== client.id) {
		throw new OAuthFlowError('invalid_grant', 'The authorization code is invalid, expired or already used.');
	}
	const redirectUri = form.get('redirect_uri');
	if (redirectUri !== null && redirectUri !== pending.redirectUri) {
		throw new OAuthFlowError('invalid_grant', 'redirect_uri does not match the authorization request.');
	}
	if (!verifyPkce(verifier, pending.codeChallenge)) {
		throw new OAuthFlowError('invalid_grant', 'PKCE verification failed.');
	}
	if (resource && resource !== pending.resource) {
		throw new OAuthFlowError('invalid_target', 'resource does not match the authorization request.');
	}

	await pruneExpiredGrants(pb);
	const access = generateSecret(ACCESS_PREFIX);
	const refresh = generateSecret(REFRESH_PREFIX);
	const now = nowS();
	await pb.collection('oauth_grants').create({
		client: client.id,
		scope: pending.scope,
		resource: pending.resource,
		access_hash: hashSecret(access),
		access_expires_at: now + ACCESS_TOKEN_TTL_S,
		refresh_hash: hashSecret(refresh),
		refresh_expires_at: now + REFRESH_TOKEN_TTL_S,
		last_used_at: now
	});
	return tokenResponse(access, refresh, pending.scope);
}

async function refreshGrant(
	pb: PocketBase,
	client: OAuthClient,
	form: URLSearchParams,
	resource: string | null
): Promise<TokenResponse> {
	const refreshToken = form.get('refresh_token');
	if (!refreshToken) throw new OAuthFlowError('invalid_request', 'refresh_token is required.');

	const grant = refreshToken.startsWith(REFRESH_PREFIX)
		? await findGrant(pb, 'refresh_hash', hashSecret(refreshToken))
		: null;
	if (!grant || grant.client !== client.id || grant.refresh_expires_at <= nowS()) {
		throw new OAuthFlowError('invalid_grant', 'The refresh token is invalid, expired or revoked.');
	}
	if (resource && resource !== grant.resource) {
		throw new OAuthFlowError('invalid_target', 'resource does not match the original grant.');
	}
	const granted = grant.scope.split(' ');
	const asked = (form.get('scope') ?? '').split(/\s+/).filter(Boolean);
	if (asked.some((s) => !granted.includes(s))) {
		throw new OAuthFlowError('invalid_scope', 'A refresh can’t add scopes that weren’t approved.');
	}

	// Rotate both tokens: the old refresh token stops working now.
	const access = generateSecret(ACCESS_PREFIX);
	const refresh = generateSecret(REFRESH_PREFIX);
	const now = nowS();
	await pb.collection('oauth_grants').update(grant.id, {
		access_hash: hashSecret(access),
		access_expires_at: now + ACCESS_TOKEN_TTL_S,
		refresh_hash: hashSecret(refresh),
		refresh_expires_at: now + REFRESH_TOKEN_TTL_S,
		last_used_at: now
	});
	return tokenResponse(access, refresh, grant.scope);
}

function tokenResponse(access: string, refresh: string, scope: string): TokenResponse {
	return {
		access_token: access,
		token_type: 'Bearer',
		expires_in: ACCESS_TOKEN_TTL_S,
		refresh_token: refresh,
		scope
	};
}

async function findGrant(
	pb: PocketBase,
	field: 'access_hash' | 'refresh_hash',
	hash: string
): Promise<OAuthGrant | null> {
	try {
		return await pb
			.collection('oauth_grants')
			.getFirstListItem<OAuthGrant>(pb.filter(`${field} = {:hash}`, { hash }), { requestKey: null });
	} catch (e) {
		if (isNotFound(e)) return null;
		throw e;
	}
}

/** Deletes grants whose refresh token has expired. Non-critical. */
async function pruneExpiredGrants(pb: PocketBase): Promise<void> {
	try {
		const expired = await pb.collection('oauth_grants').getFullList<{ id: string }>({
			filter: pb.filter('refresh_expires_at <= {:now}', { now: nowS() }),
			fields: 'id',
			requestKey: null
		});
		for (const g of expired) await pb.collection('oauth_grants').delete(g.id, { requestKey: null });
	} catch {
		/* non-critical */
	}
}

// ── Access token verification ────────────────────────────────────────────────

export interface AccessTokenInfo {
	grantId: string;
	clientId: string;
	scopes: string[];
	/** Unix seconds. */
	expiresAt: number;
	resource: string;
}

/**
 * Looks up an access token. Returns null for unknown, revoked or expired
 * tokens; throws when PocketBase can't be read, so an outage surfaces as a
 * server error instead of making clients discard valid tokens.
 */
export async function verifyAccessToken(pb: PocketBase, token: string): Promise<AccessTokenInfo | null> {
	if (!token.startsWith(ACCESS_PREFIX)) return null;
	const grant = await findGrant(pb, 'access_hash', hashSecret(token));
	const now = nowS();
	if (!grant || grant.access_expires_at <= now) return null;

	if (now - (grant.last_used_at || 0) >= LAST_USED_RESOLUTION_S) {
		await pb
			.collection('oauth_grants')
			.update(grant.id, { last_used_at: now }, { requestKey: null })
			.catch(() => { /* non-critical */ });
	}

	return {
		grantId: grant.id,
		clientId: grant.client,
		scopes: grant.scope.split(' ').filter(Boolean),
		expiresAt: grant.access_expires_at,
		resource: grant.resource
	};
}

// ── Connected apps (System Settings) ─────────────────────────────────────────

/** Live connections for the settings page, newest first. Exposes no token material. */
export async function listConnectedApps(pb: PocketBase): Promise<ConnectedApp[]> {
	const grants = await pb.collection('oauth_grants').getFullList<OAuthGrant>({
		sort: '-created',
		expand: 'client',
		fields: 'id,scope,created,last_used_at,refresh_expires_at,expand.client.client_name'
	});
	const now = nowS();
	return grants
		.filter((g) => g.refresh_expires_at > now)
		.map((g) => ({
			id: g.id,
			name: g.expand?.client?.client_name || 'Unknown app',
			canWrite: g.scope.split(' ').includes(SCOPE_WRITE),
			connected: g.created,
			lastUsed: g.last_used_at ? new Date(g.last_used_at * 1000).toISOString() : null
		}));
}

/**
 * Disconnects one app: its access and refresh tokens stop working immediately.
 * Already-disconnected apps are not an error.
 */
export async function revokeConnectedApp(pb: PocketBase, grantId: string): Promise<void> {
	try {
		await pb.collection('oauth_grants').delete(grantId);
	} catch (e) {
		if (!isNotFound(e)) throw e;
	}
}

/** Disconnects every app and voids pending authorization codes (e.g. after a password change). */
export async function revokeAllConnectedApps(pb: PocketBase): Promise<void> {
	clearAuthorizationCodes();
	const grants = await pb.collection('oauth_grants').getFullList<{ id: string }>({ fields: 'id' });
	for (const g of grants) await pb.collection('oauth_grants').delete(g.id);
}
