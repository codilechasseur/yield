import { test, expect } from '@playwright/test';

/**
 * Invoice detail page E2E tests.
 */

const CLIENT_NAME = `Detail-Client-${Date.now()}`;

test.describe('Invoice detail', () => {
	test.describe.configure({ mode: 'serial' });

	let invoiceUrl = '';

	test.beforeAll(async ({ browser }) => {
		const page = await browser.newPage();
		await page.goto('/clients');
		await page.waitForLoadState('networkidle');
		await page.getByRole('button', { name: /New Client/i }).click();
		await page.getByLabel(/^Name/i).fill(CLIENT_NAME);
		await page.getByRole('button', { name: /Save Client/i }).click();
		await page.waitForURL(/\/clients\/[^?]+/);

		await page.goto('/invoices/new');
		await page.waitForLoadState('networkidle');
		await page.getByLabel('Client *', { exact: true }).selectOption({ label: CLIENT_NAME });
		await page.getByLabel('Subject *', { exact: true }).fill('E2E invoice detail');
		await page.getByRole('button', { name: /Create Invoice/i }).click();
		await page.waitForURL(
			(url) => url.pathname.startsWith('/invoices/') && url.pathname !== '/invoices/new',
			{ timeout: 30_000 }
		);
		invoiceUrl = page.url();
		await page.close();
	});

	test('Edit is reachable directly from the toolbar', async ({ page }) => {
		await page.goto(invoiceUrl);
		await page.waitForLoadState('networkidle');
		await page.getByRole('link', { name: /^Edit$/ }).click();
		await page.waitForURL(/\/invoices\/[^/]+\/edit$/);
		await expect(page.getByRole('heading', { name: /Edit Invoice/i })).toBeVisible();
	});
});

test.describe('Invoice edit activity', () => {
	test.describe.configure({ mode: 'serial' });

	const client = `Edit-Activity-Client-${Date.now()}`;
	let invoiceUrl = '';

	test.beforeAll(async ({ browser }) => {
		const page = await browser.newPage();
		await page.goto('/clients');
		await page.waitForLoadState('networkidle');
		await page.getByRole('button', { name: /New Client/i }).click();
		await page.getByLabel(/^Name/i).fill(client);
		await page.getByRole('button', { name: /Save Client/i }).click();
		await page.waitForURL(/\/clients\/[^?]+/);

		await page.goto('/invoices/new');
		await page.waitForLoadState('networkidle');
		await page.getByLabel('Client *', { exact: true }).selectOption({ label: client });
		await page.getByLabel('Subject *', { exact: true }).fill('E2E invoice detail');
		await page.getByRole('button', { name: /Create Invoice/i }).click();
		await page.waitForURL(
			(url) => url.pathname.startsWith('/invoices/') && url.pathname !== '/invoices/new',
			{ timeout: 30_000 }
		);
		invoiceUrl = page.url();
		await page.close();
	});

	test('saving without changes does not log an edit', async ({ page }) => {
		await page.goto(`${invoiceUrl}/edit`);
		await page.waitForLoadState('networkidle');
		await page.getByRole('button', { name: /Save Changes/i }).click();
		await page.waitForURL((url) => url.href === invoiceUrl);
		await page.waitForLoadState('networkidle');
		await expect(page.getByText(/^Updated |details updated$/)).toHaveCount(0);
	});

	test('saving a change logs which field changed', async ({ page }) => {
		await page.goto(`${invoiceUrl}/edit`);
		await page.waitForLoadState('networkidle');
		await page.getByLabel('Subject').fill('Retainer — September');
		await page.getByRole('button', { name: /Save Changes/i }).click();
		await page.waitForURL((url) => url.href === invoiceUrl);
		await expect(page.getByText('Updated subject', { exact: true })).toBeVisible();
	});
});

test.describe('Invoice subject', () => {
	test('is required to create an invoice', async ({ page }) => {
		await page.goto('/invoices/new');
		await page.waitForLoadState('networkidle');
		const subject = page.getByLabel('Subject *', { exact: true });
		await expect(subject).toHaveAttribute('required', '');
		await page.getByRole('button', { name: /Create Invoice/i }).click();
		await expect(page).toHaveURL(/\/invoices\/new$/);
		expect(await subject.evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
	});
});
