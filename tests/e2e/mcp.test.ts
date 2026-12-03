import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

// The MCP endpoint and the OAuth flow AI assistants use to reach it: discovery,
// dynamic client registration, the consent page (behind the app login), token
// exchange and refresh, the tools themselves, and disconnecting from settings.

const TEST_PASSWORD = process.env.APP_PASSWORD || 'testpassword123';
const signedOut = { cookies: [], origins: [] };
// Registered without a port: like a native app, each test listens on whatever
// loopback port is free, which the server must accept (RFC 8252).
const REGISTERED_REDIRECT = 'http://127.0.0.1/callback';

interface Tokens {
	access_token: string;
	refresh_token: string;
	scope: string;
	expires_in: number;
}

const unique = (label: string) => `${label} ${Date.now()}-${randomBytes(2).toString('hex')}`;

function pkce() {
	const verifier = randomBytes(32).toString('base64url');
	return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function registerApp(request: APIRequestContext, name: string): Promise<string> {
	const res = await request.post('/oauth/register', {
		data: { client_name: name, redirect_uris: [REGISTERED_REDIRECT], token_endpoint_auth_method: 'none' }
	});
	expect(res.status()).toBe(201);
	return (await res.json()).client_id;
}

function authorizeUrl(origin: string, clientId: string, challenge: string, state: string, redirectUri: string) {
	return (
		'/oauth/authorize?' +
		new URLSearchParams({
			response_type: 'code',
			client_id: clientId,
			redirect_uri: redirectUri,
			code_challenge: challenge,
			code_challenge_method: 'S256',
			state,
			scope: 'yield:read yield:write',
			resource: `${origin}/mcp`
		})
	);
}

/**
 * A loopback HTTP server standing in for the connecting app's OAuth callback,
 * as Claude Code runs one. `received` resolves with the URL the browser was
 * sent back to.
 */
async function startCallbackServer(): Promise<{ redirectUri: string; received: Promise<URL>; close: () => void }> {
	let resolve: (url: URL) => void;
	const received = new Promise<URL>((r) => (resolve = r));
	const server = createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/plain' }).end('You can close this window.');
		resolve(new URL(req.url!, `http://${req.headers.host}`));
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const { port } = server.address() as AddressInfo;
	return { redirectUri: `http://127.0.0.1:${port}/callback`, received, close: () => server.close() };
}

/** The consent page is showing a request from the app called `name`. */
async function expectConsentFor(page: Page, name: string) {
	await expect(page.getByRole('heading', { name: /^Connect an app to / })).toBeVisible();
	await expect(page.getByText(name, { exact: true })).toBeVisible();
}

/** Runs the whole connection flow in the browser and returns the token response. */
async function connect(
	page: Page,
	request: APIRequestContext,
	baseURL: string,
	opts: { name: string; allowWrite?: boolean }
): Promise<{ clientId: string; tokens: Tokens }> {
	const origin = new URL(baseURL).origin;
	const clientId = await registerApp(request, opts.name);
	const { verifier, challenge } = pkce();
	const callback = await startCallbackServer();

	await page.goto(authorizeUrl(origin, clientId, challenge, 'state-1', callback.redirectUri));
	await expectConsentFor(page, opts.name);
	// Write access is opt-in.
	const allowWrite = page.getByLabel('Allow changes');
	await expect(allowWrite).not.toBeChecked();
	if (opts.allowWrite !== false) await allowWrite.check();
	await page.getByRole('button', { name: 'Allow access' }).click();

	const redirect = await callback.received.finally(callback.close);
	expect(redirect.pathname).toBe('/callback');
	expect(redirect.searchParams.get('state')).toBe('state-1');
	expect(redirect.searchParams.get('iss')).toBe(origin);

	const res = await request.post('/oauth/token', {
		form: {
			grant_type: 'authorization_code',
			client_id: clientId,
			code: redirect.searchParams.get('code')!,
			code_verifier: verifier,
			redirect_uri: callback.redirectUri,
			resource: `${origin}/mcp`
		}
	});
	expect(res.status()).toBe(200);
	expect(res.headers()['cache-control']).toContain('no-store');
	return { clientId, tokens: await res.json() };
}

async function mcpClient(baseURL: string, accessToken: string): Promise<Client> {
	const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseURL), {
		requestInit: { headers: { Authorization: `Bearer ${accessToken}` } }
	});
	const client = new Client({ name: 'yield-e2e', version: '1.0.0' });
	await client.connect(transport);
	return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
	const result = await client.callTool({ name, arguments: args });
	const text = (result.content as { type: string; text: string }[])[0].text;
	expect(result.isError, `${name}: ${text}`).toBeFalsy();
	return JSON.parse(text);
}

function mcpPost(request: APIRequestContext, token?: string) {
	return request.post('/mcp', {
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...(token ? { Authorization: `Bearer ${token}` } : {})
		},
		data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
	});
}

// ── Discovery ────────────────────────────────────────────────────────────────

test.describe('MCP discovery', () => {
	test.use({ storageState: signedOut });

	test('publishes protected-resource and authorization-server metadata', async ({ request, baseURL }) => {
		const origin = new URL(baseURL!).origin;

		for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
			const res = await request.get(path);
			expect(res.status(), path).toBe(200);
			expect(await res.json()).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [origin] });
		}
		expect((await request.get('/.well-known/oauth-protected-resource/other')).status()).toBe(404);

		const as = await request.get('/.well-known/oauth-authorization-server');
		expect(as.headers()['access-control-allow-origin']).toBe('*');
		expect(await as.json()).toMatchObject({
			issuer: origin,
			authorization_endpoint: `${origin}/oauth/authorize`,
			token_endpoint: `${origin}/oauth/token`,
			registration_endpoint: `${origin}/oauth/register`,
			code_challenge_methods_supported: ['S256']
		});
	});

	test('the MCP endpoint challenges unauthenticated requests', async ({ request, baseURL }) => {
		const origin = new URL(baseURL!).origin;
		const res = await mcpPost(request);
		expect(res.status()).toBe(401);
		const challenge = res.headers()['www-authenticate'];
		expect(challenge).toMatch(/^Bearer /);
		expect(challenge).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
		// No scope= hint: MCP clients request exactly that scope, which would
		// leave them read-only. Without it they ask for scopes_supported.
		expect(challenge).not.toContain('scope=');

		expect((await mcpPost(request, 'yat_not-a-real-token')).status()).toBe(401);
	});

	test('answers CORS preflight requests', async ({ request }) => {
		const res = await request.fetch('/mcp', { method: 'OPTIONS' });
		expect(res.status()).toBe(204);
		expect(res.headers()['access-control-allow-headers']).toContain('Authorization');
	});
});

// ── Registration and consent ─────────────────────────────────────────────────

test.describe('OAuth registration and consent', () => {
	test('registration refuses unsafe redirect URIs', async ({ request }) => {
		const res = await request.post('/oauth/register', { data: { redirect_uris: ['javascript:alert(1)'] } });
		expect(res.status()).toBe(400);
		expect(await res.json()).toMatchObject({ error: 'invalid_redirect_uri' });
	});

	test('an unknown app gets an explanation, not a redirect', async ({ page }) => {
		const { challenge } = pkce();
		await page.goto(authorizeUrl('http://x', 'zzzzzzzzzzzzzzz', challenge, 's', 'http://127.0.0.1:1/callback'));
		await expect(page.getByRole('heading', { name: 'Can’t connect this app' })).toBeVisible();
		await expect(page.getByRole('alert')).toContainText('isn’t registered');
	});

	test('a bad request from a registered app is shown, not redirected, until the person chooses to go back', async ({
		page,
		request,
		baseURL
	}) => {
		const clientId = await registerApp(request, unique('Bad Request App'));
		const callback = await startCallbackServer();
		const params = new URL(authorizeUrl(new URL(baseURL!).origin, clientId, pkce().challenge, 'bad-state', callback.redirectUri), 'http://x').searchParams;
		params.set('response_type', 'token');
		await page.goto('/oauth/authorize?' + params);

		await expect(page).toHaveURL(/\/oauth\/authorize\?/);
		await expect(page.getByRole('heading', { name: 'Can’t connect this app' })).toBeVisible();
		await expect(page.getByRole('alert')).toContainText('Only the authorization code flow');
		await page.getByRole('button', { name: /^Return to 127\.0\.0\.1:\d+$/ }).click();

		const redirect = await callback.received.finally(callback.close);
		expect(redirect.searchParams.get('error')).toBe('unsupported_response_type');
		expect(redirect.searchParams.get('state')).toBe('bad-state');
	});

	test('an app Yield doesn’t recognise is flagged, with its return address up front', async ({ page, request, baseURL }) => {
		const name = unique('Claude');
		const res = await request.post('/oauth/register', {
			data: { client_name: name, redirect_uris: ['https://claude-ai.example/cb'], token_endpoint_auth_method: 'none' }
		});
		const { client_id } = await res.json();
		await page.goto(authorizeUrl(new URL(baseURL!).origin, client_id, pkce().challenge, 's', 'https://claude-ai.example/cb'));
		await expectConsentFor(page, name);
		await expect(page.getByRole('definition').filter({ hasText: 'claude-ai.example' })).toBeVisible();
		await expect(page.getByRole('note')).toContainText('doesn’t recognise this app');
		await expect(page.getByLabel('Allow changes')).not.toBeChecked();
	});

	test('declining sends access_denied back to the app', async ({ page, request, baseURL }) => {
		const name = unique('Declined App');
		const clientId = await registerApp(request, name);
		const callback = await startCallbackServer();
		const violations: string[] = [];
		page.on('console', (msg) => {
			if (/Content Security Policy/i.test(msg.text())) violations.push(msg.text());
		});
		await page.goto(authorizeUrl(new URL(baseURL!).origin, clientId, pkce().challenge, 'deny-state', callback.redirectUri));
		await expectConsentFor(page, name);
		// A loopback app (on this device) isn't flagged as unrecognised.
		await expect(page.getByRole('note')).toHaveCount(0);
		expect(violations).toEqual([]);
		await page.getByRole('button', { name: 'Cancel' }).click();

		const redirect = await callback.received.finally(callback.close);
		expect(redirect.searchParams.get('error')).toBe('access_denied');
		expect(redirect.searchParams.get('state')).toBe('deny-state');
		expect(redirect.searchParams.has('code')).toBe(false);
	});

	test.describe('when signed out', () => {
		test.use({ storageState: signedOut });

		test('the consent page asks for the app password first, then continues', async ({ page, request, baseURL }) => {
			const name = unique('Signed Out App');
			const clientId = await registerApp(request, name);
			const callback = await startCallbackServer();

			await page.goto(authorizeUrl(new URL(baseURL!).origin, clientId, pkce().challenge, 'login-state', callback.redirectUri));
			await expect(page).toHaveURL(/\/login\?next=/);
			await page.getByLabel('Password', { exact: true }).fill(TEST_PASSWORD);
			await page.getByRole('button', { name: /Sign in/i }).click();

			await expectConsentFor(page, name);
			await page.getByRole('button', { name: 'Allow access' }).click();
			expect((await callback.received.finally(callback.close)).searchParams.get('code')).toMatch(/^yac_/);
		});
	});
});

// ── Using the connection ─────────────────────────────────────────────────────

test.describe('MCP tools over an OAuth connection', () => {
	test('an assistant can create a client and invoice, then record a payment', async ({ page, request, baseURL }) => {
		const { tokens } = await connect(page, request, baseURL!, { name: unique('Full Access App') });
		expect(tokens.scope).toBe('yield:read yield:write');
		const client = await mcpClient(baseURL!, tokens.access_token);

		try {
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['get_overview', 'create_invoice', 'record_payment']));

			const clientName = unique('MCP Client');
			const created = await callTool(client, 'create_client', { name: clientName, currency: 'CAD' });
			expect(created.name).toBe(clientName);

			const invoice = await callTool(client, 'create_invoice', {
				client: clientName,
				subject: 'Built by an assistant',
				items: [{ description: 'Consulting', quantity: 2, unit_price: 100 }],
				tax_percent: 0
			});
			expect(invoice).toMatchObject({ status: 'draft', total: 200, client: { name: clientName } });

			const detail = await callTool(client, 'get_invoice', { invoice: invoice.number });
			expect(detail.items).toEqual([{ description: 'Consulting', quantity: 2, unit_price: 100, amount: 200 }]);

			const payment = await callTool(client, 'record_payment', { invoice: invoice.number, amount: 50, note: 'Deposit' });
			expect(payment).toMatchObject({ paid: 50, balance: 150 });

			const listed = await callTool(client, 'list_invoices', { client: clientName });
			expect(listed.invoices.map((i: { number: string }) => i.number)).toEqual([invoice.number]);

			const overview = await callTool(client, 'get_overview');
			expect(overview.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);

			// The web app shows what the assistant did.
			await page.goto(invoice.url);
			await expect(page.getByRole('heading', { name: 'INVOICE' })).toBeVisible();
			await expect(page.getByText(invoice.number, { exact: true }).first()).toBeVisible();
			await expect(page.getByText('Payment of 50 recorded — Deposit')).toBeVisible();
		} finally {
			await client.close();
		}
	});

	test('a read-only connection only gets read tools', async ({ page, request, baseURL }) => {
		const { tokens } = await connect(page, request, baseURL!, { name: unique('Read Only App'), allowWrite: false });
		expect(tokens.scope).toBe('yield:read');
		const client = await mcpClient(baseURL!, tokens.access_token);
		try {
			const names = (await client.listTools()).tools.map((t) => t.name);
			expect(names).toContain('list_invoices');
			expect(names).not.toContain('create_invoice');
			expect(names).not.toContain('record_payment');
		} finally {
			await client.close();
		}
	});

	test('refresh tokens rotate, and disconnecting in settings revokes access', async ({ page, request, baseURL }) => {
		const name = unique('Rotating App');
		const { clientId, tokens } = await connect(page, request, baseURL!, { name });

		const refresh = (token: string) =>
			request.post('/oauth/token', { form: { grant_type: 'refresh_token', client_id: clientId, refresh_token: token } });

		const rotated = await refresh(tokens.refresh_token);
		expect(rotated.status()).toBe(200);
		const next: Tokens = await rotated.json();
		expect(next.refresh_token).not.toBe(tokens.refresh_token);

		expect((await refresh(tokens.refresh_token)).status()).toBe(400);
		expect((await mcpPost(request, tokens.access_token)).status()).toBe(401);
		expect((await mcpPost(request, next.access_token)).status()).toBe(200);

		await page.goto('/settings/system#assistants');
		await expect(page.getByRole('heading', { name: 'AI assistants' })).toBeVisible();
		const row = page.getByRole('listitem').filter({ hasText: name });
		await expect(row).toContainText('Read & write');
		await row.getByRole('button', { name: `Disconnect ${name}` }).click();
		await expect(page.getByText(`${name} disconnected`)).toBeVisible();
		await expect(page.getByRole('listitem').filter({ hasText: name })).toHaveCount(0);

		expect((await mcpPost(request, next.access_token)).status()).toBe(401);
		expect((await refresh(next.refresh_token)).status()).toBe(400);
	});
});
