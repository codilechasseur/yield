import { test, expect } from '@playwright/test';

// Regression tests for the security hardening. auth.setup.ts has already set a
// password, so /setup must stay closed from here on.

const TEST_PASSWORD = process.env.APP_PASSWORD || 'testpassword123';
const signedOut = { cookies: [], origins: [] };

test.describe('Setup route once a password exists', () => {
	test.use({ storageState: signedOut });

	test('GET /setup redirects to /login', async ({ page }) => {
		await page.goto('/setup');
		await expect(page).toHaveURL(/\/login/);
	});

	test('POSTing the setup action cannot replace the password', async ({ page, request, baseURL }) => {
		// SvelteKit answers action POSTs with a JSON envelope, and a successful
		// setup also redirects to /login — so the proof is that the original
		// password still works afterwards.
		await request.post('/setup?/setup', {
			form: { password: 'attacker-password', confirm: 'attacker-password' },
			headers: { Origin: new URL(baseURL!).origin },
			maxRedirects: 0
		});

		await page.goto('/login');
		await page.getByLabel('Password', { exact: true }).fill(TEST_PASSWORD);
		await page.getByRole('button', { name: /Sign in/i }).click();
		await expect(page).toHaveURL('/');
	});
});

test.describe('Login redirect target', () => {
	test.use({ storageState: signedOut });

	test('an external next= URL is ignored after signing in', async ({ page }) => {
		await page.goto('/login?next=' + encodeURIComponent('https://evil.example/phish'));
		await page.getByLabel('Password', { exact: true }).fill(TEST_PASSWORD);
		await page.getByRole('button', { name: /Sign in/i }).click();
		await expect(page).toHaveURL('/');
	});

	test('a same-origin next= path is honoured', async ({ page }) => {
		await page.goto('/login?next=' + encodeURIComponent('/clients'));
		await page.getByLabel('Password', { exact: true }).fill(TEST_PASSWORD);
		await page.getByRole('button', { name: /Sign in/i }).click();
		await expect(page).toHaveURL('/clients');
	});

	test('protected pages redirect to login when signed out', async ({ page }) => {
		await page.goto('/invoices?page=2');
		await expect(page).toHaveURL(/\/login\?next=%2Finvoices%3Fpage%3D2/);
	});
});

test.describe('Security headers', () => {
	test('pages send CSP, framing and sniffing protections', async ({ request }) => {
		const res = await request.get('/');
		expect(res.status()).toBe(200);
		const headers = res.headers();
		expect(headers['x-frame-options']).toBe('DENY');
		expect(headers['x-content-type-options']).toBe('nosniff');
		expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
		expect(headers['content-security-policy']).toContain("object-src 'none'");
	});

	test('the app renders without CSP violations', async ({ page }) => {
		const violations: string[] = [];
		page.on('console', (msg) => {
			if (/Content Security Policy/i.test(msg.text())) violations.push(msg.text());
		});
		await page.goto('/');
		await expect(page.getByText('Outstanding').first()).toBeVisible();
		await page.goto('/settings/system');
		await expect(page.getByRole('heading', { name: 'Password Protection' })).toBeVisible();
		expect(violations).toEqual([]);
	});
});

test.describe('Changing the password', () => {
	test('requires the current password', async ({ page }) => {
		await page.goto('/settings/system');
		await page.getByLabel('Current password').fill('definitely-not-the-password');
		await page.getByLabel('New password').fill('another-password-123');
		await page.getByRole('button', { name: 'Update password' }).click();
		await expect(page.getByText('Current password is incorrect.')).toBeVisible();

		// Still signed in with the original password (nothing changed).
		await page.goto('/');
		await expect(page).toHaveURL('/');
	});

	test('the remove-password option is gone', async ({ page }) => {
		await page.goto('/settings/system');
		await expect(page.getByRole('heading', { name: 'Password Protection' })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Remove password' })).toHaveCount(0);
	});
});

test.describe('PocketBase API rules', () => {
	test('collections refuse unauthenticated access', async ({ request }) => {
		const pbUrl = process.env.PB_URL || 'http://localhost:8090';
		for (const collection of ['settings', 'clients', 'invoices', 'oauth_clients', 'oauth_grants']) {
			const res = await request.get(`${pbUrl}/api/collections/${collection}/records`);
			expect(res.status(), collection).toBe(403);
		}
		const create = await request.post(`${pbUrl}/api/collections/clients/records`, {
			data: { name: 'Anonymous' }
		});
		expect(create.status()).toBe(403);
	});
});

// SvelteKit's built-in CSRF check is replaced by one in hooks.server.ts that
// exempts only the OAuth token endpoint (see isForbiddenCrossSiteForm).
test.describe('Cross-site form posts', () => {
	test('are refused on app routes', async ({ request }) => {
		for (const origin of ['https://evil.example', null]) {
			const res = await request.post('/settings/system?/setPassword', {
				form: { current_password: TEST_PASSWORD, password: 'attacker-password' },
				headers: origin ? { Origin: origin } : {},
				maxRedirects: 0
			});
			expect(res.status(), `Origin ${origin}`).toBe(403);
			expect(await res.text()).toMatch(/Cross-site POST form submissions are forbidden/);
		}
	});

	test('still work from the app itself', async ({ request, baseURL }) => {
		const res = await request.post('/settings/system?/disconnectApp', {
			form: { id: 'doesnotexist123' },
			headers: { Origin: new URL(baseURL!).origin, Accept: 'application/json' },
			maxRedirects: 0
		});
		expect(res.status()).toBe(200);
	});

	test('are allowed on the OAuth token endpoint, which checks its own credentials', async ({ request }) => {
		const res = await request.post('/oauth/token', {
			form: { grant_type: 'authorization_code', client_id: 'nope', code: 'x', code_verifier: 'y' }
		});
		expect(res.status()).toBe(401);
		expect(await res.json()).toMatchObject({ error: 'invalid_client' });
	});
});

test.describe('JSON endpoints', () => {
	test('refuse a body not declared as application/json', async ({ request }) => {
		// A cross-site page can send this without a CORS preflight (e.g. a Blob
		// body), and request.json() would happily parse it.
		const res = await request.post('/api/clients', {
			headers: { 'Content-Type': 'application/octet-stream' },
			data: Buffer.from(JSON.stringify({ name: 'Forged Client' }))
		});
		expect(res.status()).toBe(415);
		const clients = await (await request.get('/api/clients')).json();
		expect(clients.clients.map((c: { name: string }) => c.name)).not.toContain('Forged Client');
	});
});

test.describe('Protocol-relative paths', () => {
	test('are refused before routing', async ({ request, baseURL }) => {
		const res = await request.get(`${new URL(baseURL!).origin}//evil.example/login`, { maxRedirects: 0 });
		expect(res.status()).toBe(404);
	});
});

test.describe('Settings page data', () => {
	test('never includes stored secrets', async ({ request }) => {
		for (const path of ['/settings/__data.json', '/settings/system/__data.json']) {
			const res = await request.get(path);
			expect(res.status(), path).toBe(200);
			const body = await res.text();
			// A password is set (auth.setup.ts), so the hash used to appear here.
			expect(body, path).toContain('has_smtp_pass');
			for (const key of ['"smtp_pass"', '"harvest_token"', '"app_password_hash"']) {
				expect(body, `${path} ${key}`).not.toContain(key);
			}
		}
	});
});

test.describe('Expected errors', () => {
	// SvelteKit 3 passes every error to handleError, including 404s. Those must
	// keep their status and message and stay out of the debug error log; only
	// real crashes belong there.
	test('404s keep their message and are not logged as server errors', async ({ page, request }) => {
		const cases = [
			{ path: `/no-such-page-${Date.now()}`, message: 'Not Found' },
			{ path: `/estimates/missing${Date.now()}/edit`, message: 'Estimate not found' }
		];
		for (const { path, message } of cases) {
			const res = await page.goto(path);
			expect(res?.status(), path).toBe(404);
			await expect(page.getByText(message), path).toBeVisible();
		}

		const logged = await (await request.get('/api/debug/server-errors')).json();
		const urls = logged.map((e: { url?: string }) => e.url);
		for (const { path } of cases) expect(urls, path).not.toContain(path);
	});
});
