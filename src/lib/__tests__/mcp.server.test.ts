import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('#lib/mail.server.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/mail.server.js')>()),
	sendInvoiceEmail: vi.fn()
}));

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { sendInvoiceEmail } from '#lib/mail.server.js';
import { getServerErrors } from '#lib/server-error-log.server.js';
import { SCOPE_READ, SCOPE_WRITE } from '../oauth.server.js';
import { createYieldMcpServer } from '../mcp.server.js';
import { FakePocketBase } from './fake-pb.js';

const ORIGIN = 'https://yield.example.com';
const T0 = Date.parse('2026-12-03T12:00:00Z');
const READ_TOOLS = ['get_overview', 'list_invoices', 'get_invoice', 'list_clients', 'get_client'];
const WRITE_TOOLS = ['create_client', 'create_invoice', 'update_invoice', 'set_invoice_status', 'record_payment', 'send_invoice', 'delete_invoice'];

let fake: FakePocketBase;
let client: Client;

/** Connects a real MCP client to the server in-process, as a token with `scopes`. */
async function connect(scopes: string[]) {
	const handler = createMcpHandler(() => createYieldMcpServer({ origin: ORIGIN, scopes, getPb: async () => fake.asPb() }));
	const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
		fetch: (url, init) =>
			handler.fetch(new Request(url, init), { authInfo: { token: 't', clientId: 'c', scopes, expiresAt: T0 / 1000 + 3600 } })
	});
	client = new Client({ name: 'test', version: '1.0.0' });
	await client.connect(transport);
}

async function call(name: string, args: Record<string, unknown> = {}) {
	const result = await client.callTool({ name, arguments: args });
	const text = (result.content as { type: string; text: string }[])[0]?.text ?? '';
	return { isError: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
}

/** Calls a tool that must succeed and returns its JSON. */
async function ok(name: string, args: Record<string, unknown> = {}) {
	const result = await call(name, args);
	if (result.isError) throw new Error(`${name} failed: ${result.text}`);
	return result.data;
}

function seed() {
	fake.records('settings').push({
		id: 'set000000000001',
		default_tax_percent: 13,
		default_currency: 'CAD',
		default_hourly_rate: 90,
		invoice_default_notes: 'Thank you!',
		invoice_next_number: 2,
		smtp_host: '',
		smtp_from_email: ''
	});
	fake.records('clients').push(
		{ id: 'cliacme00000001', name: 'Acme Corp', email: 'ap@acme.test', currency: 'USD', default_hourly_rate: 120, archived: false },
		{ id: 'cliacme00000002', name: 'Acme Labs', email: '', currency: 'CAD', default_hourly_rate: 0, archived: false },
		{ id: 'cliold000000001', name: 'Old Co', currency: 'CAD', archived: true }
	);
	fake.records('invoices').push({
		id: 'inv000000000001',
		number: 'INV-1',
		client: 'cliacme00000001',
		subject: 'Retainer',
		status: 'sent',
		issue_date: '2026-10-01 00:00:00.000Z',
		due_date: '2026-10-31 00:00:00.000Z',
		payment_terms: 'net_30',
		tax_percent: 0,
		paid_amount: 0,
		notes: ''
	});
	fake.records('invoice_items').push({ id: 'itm000000000001', invoice: 'inv000000000001', description: 'Retainer', quantity: 1, unit_price: 500 });
}

beforeEach(() => {
	vi.spyOn(Date, 'now').mockReturnValue(T0);
	vi.mocked(sendInvoiceEmail).mockReset();
	fake = new FakePocketBase();
	seed();
});

afterEach(async () => {
	await client?.close();
	vi.restoreAllMocks();
});

// ── Capabilities ─────────────────────────────────────────────────────────────

describe('tool registration', () => {
	it('offers only read tools to a read-only connection, and says so', async () => {
		await connect([SCOPE_READ]);
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual(READ_TOOLS);
		expect(client.getInstructions()).toMatch(/read-only/);
		for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
	});

	it('adds the write tools when changes were allowed', async () => {
		await connect([SCOPE_READ, SCOPE_WRITE]);
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
		expect(client.getInstructions()).not.toMatch(/read-only/);

		const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
		expect(byName.delete_invoice.annotations?.destructiveHint).toBe(true);
		expect(byName.send_invoice.annotations?.openWorldHint).toBe(true);
		expect(byName.create_invoice.annotations?.readOnlyHint).toBe(false);
	});

	it('refuses write tools on a read-only connection', async () => {
		await connect([SCOPE_READ]);
		await expect(client.callTool({ name: 'create_client', arguments: { name: 'Sneaky' } })).rejects.toThrow(/not found/);
		expect(fake.records('clients')).toHaveLength(3);
	});
});

// ── Read tools ───────────────────────────────────────────────────────────────

describe('read tools', () => {
	beforeEach(() => connect([SCOPE_READ]));

	it('get_overview reports what is overdue', async () => {
		const overview = await ok('get_overview');
		expect(overview.overdue.invoice_count).toBe(1);
		expect(overview.overdue.invoices[0]).toMatchObject({ number: 'INV-1', client: 'Acme Corp', days_overdue: 33, balance: 500, currency: 'USD' });
	});

	it('list_invoices filters by status and client name', async () => {
		expect((await ok('list_invoices', { status: 'overdue' })).invoices.map((i: { number: string }) => i.number)).toEqual(['INV-1']);
		expect((await ok('list_invoices', { client: 'Acme Labs' })).total_invoices).toBe(0);
	});

	it('get_invoice and get_client look records up by what a person would say', async () => {
		expect(await ok('get_invoice', { invoice: 'INV-1' })).toMatchObject({ total: 500, url: `${ORIGIN}/invoices/inv000000000001` });
		expect(await ok('get_client', { client: 'acme corp' })).toMatchObject({ id: 'cliacme00000001', totals: { overdue_balance: 500 } });
		expect((await ok('list_clients')).total_clients).toBe(2);
	});

	it('reports ambiguous and missing records as tool errors the assistant can act on', async () => {
		const ambiguous = await call('get_client', { client: 'acme' });
		expect(ambiguous).toMatchObject({ isError: true });
		expect(ambiguous.text).toMatch(/Several clients match "acme"/);
		expect((await call('get_invoice', { invoice: 'INV-404' })).text).toMatch(/No invoice/);
	});

	it('rejects malformed arguments', async () => {
		expect((await call('list_invoices', { issued_from: '03/12/2026' })).isError).toBe(true);
		expect((await call('list_invoices', { status: 'late' })).isError).toBe(true);
	});

	it('logs unexpected failures and hides their details', async () => {
		fake.fail('invoices', 'getFullList', new Error('connection reset by peer'));
		const result = await call('get_overview');
		expect(result.isError).toBe(true);
		expect(result.text).toMatch(/unexpected error/);
		expect(result.text).not.toMatch(/connection reset/);
		expect(getServerErrors().at(-1)?.message).toMatch(/get_overview failed: connection reset by peer/);
	});
});

// ── Write tools ──────────────────────────────────────────────────────────────

describe('create_client', () => {
	beforeEach(() => connect([SCOPE_READ, SCOPE_WRITE]));

	it('creates a client with the default currency', async () => {
		const created = await ok('create_client', { name: 'Zeta Inc', email: 'billing@zeta.test', default_hourly_rate: 150 });
		expect(created).toMatchObject({ created: true, name: 'Zeta Inc', currency: 'CAD', default_hourly_rate: 150 });
		expect(fake.records('clients').at(-1)).toMatchObject({ name: 'Zeta Inc', email: 'billing@zeta.test', archived: false });
	});

	it('upper-cases an explicit currency', async () => {
		expect((await ok('create_client', { name: 'Euro GmbH', currency: 'eur' })).currency).toBe('EUR');
	});

	it('refuses a duplicate name, even archived', async () => {
		const result = await call('create_client', { name: 'old co' });
		expect(result.isError).toBe(true);
		expect(result.text).toMatch(/already exists.*archived/);
	});
});

describe('create_invoice', () => {
	beforeEach(() => connect([SCOPE_READ, SCOPE_WRITE]));

	it('creates a draft with sensible defaults', async () => {
		const created = await ok('create_invoice', {
			client: 'Acme Corp',
			subject: 'December work',
			items: [{ description: 'Development', quantity: 10 }, { description: 'Hosting', unit_price: 25 }]
		});
		expect(created).toMatchObject({
			created: true,
			number: 'INV-2',
			status: 'draft',
			client: { name: 'Acme Corp' },
			issue_date: '2026-12-03',
			due_date: '2027-01-02',
			payment_terms: 'net_30',
			tax_percent: 13,
			notes: 'Thank you!',
			subtotal: 1225, // 10 × 120 (client rate) + 25
			total: 1384.25,
			currency: 'USD'
		});
		expect(created.items.map((i: { amount: number }) => i.amount)).toEqual([1200, 25]);
		expect(fake.records('invoice_logs').map((l) => l.action)).toEqual(['invoice_created']);
		expect(fake.records('settings')[0].invoice_next_number).toBe(3);
	});

	it('falls back to the business rate and honours explicit terms, dates, tax and number', async () => {
		const created = await ok('create_invoice', {
			client: 'Acme Labs',
			subject: 'Consulting',
			items: [{ description: 'Consulting', quantity: 2 }],
			issue_date: '2026-12-01',
			due_date: '2026-12-20',
			tax_percent: 0,
			notes: '',
			number: 'CUSTOM-9'
		});
		expect(created).toMatchObject({ number: 'CUSTOM-9', payment_terms: 'custom', due_date: '2026-12-20', total: 180, notes: '' });
	});

	it('refuses archived clients and items with no price to fall back on', async () => {
		expect((await call('create_invoice', { client: 'Old Co', subject: 'S', items: [{ description: 'x', unit_price: 1 }] })).text).toMatch(/archived/);

		fake.records('settings')[0].default_hourly_rate = 0;
		const unpriced = await call('create_invoice', { client: 'Acme Labs', subject: 'S', items: [{ description: 'x' }] });
		expect(unpriced.isError).toBe(true);
		expect(unpriced.text).toMatch(/no unit_price/);
		expect(fake.records('invoices')).toHaveLength(1);
	});

	it('reports a taken invoice number', async () => {
		const result = await call('create_invoice', { client: 'Acme Labs', subject: 'S', items: [{ description: 'x', unit_price: 1 }], number: 'INV-1' });
		expect(result).toMatchObject({ isError: true, text: 'Number is already in use' });
	});

	it('requires a subject', async () => {
		for (const subject of [undefined, '', '   ']) {
			const result = await call('create_invoice', { client: 'Acme Labs', subject, items: [{ description: 'x', unit_price: 1 }] });
			expect(result.isError, JSON.stringify(subject)).toBe(true);
		}
		expect(fake.records('invoices')).toHaveLength(1);
	});
});

describe('update_invoice', () => {
	beforeEach(() => connect([SCOPE_READ, SCOPE_WRITE]));

	it("won't clear the subject", async () => {
		expect((await call('update_invoice', { invoice: 'INV-1', subject: ' ' })).isError).toBe(true);
		expect(fake.records('invoices')[0].subject).toBe('Retainer');
	});

	it('recalculates the due date when terms change', async () => {
		const result = await ok('update_invoice', { invoice: 'INV-1', payment_terms: 'net_15' });
		expect(result.changes).toBe('Updated payment terms and due date');
		expect(result.invoice).toMatchObject({ payment_terms: 'net_15', due_date: '2026-10-16' });
	});

	it('replaces line items and moves the invoice to another client', async () => {
		const result = await ok('update_invoice', {
			invoice: 'INV-1',
			client: 'Acme Labs',
			items: [{ description: 'Audit', quantity: 3, unit_price: 100 }]
		});
		expect(result.changes).toBe('Updated client and line items');
		expect(result.invoice).toMatchObject({ client: { name: 'Acme Labs' }, total: 300 });
	});

	it('says when nothing would change', async () => {
		expect((await call('update_invoice', { invoice: 'INV-1' })).text).toMatch(/Nothing to change/);
		expect((await ok('update_invoice', { invoice: 'INV-1', subject: 'Retainer' })).changes).toMatch(/Nothing changed/);
	});
});

describe('payments and status', () => {
	beforeEach(() => connect([SCOPE_READ, SCOPE_WRITE]));

	it('record_payment defaults to the full balance and marks the invoice paid', async () => {
		expect(await ok('record_payment', { invoice: 'INV-1', note: 'Cheque' })).toMatchObject({
			recorded: 500,
			currency: 'USD',
			balance: 0,
			status: 'paid'
		});
		expect((await call('record_payment', { invoice: 'INV-1' })).text).toMatch(/already marked paid/);
	});

	it('record_payment passes business rule errors through', async () => {
		expect((await call('record_payment', { invoice: 'INV-1', amount: 501 })).text).toBe('Payment amount exceeds remaining balance');
	});

	it('set_invoice_status reports the transition', async () => {
		expect(await ok('set_invoice_status', { invoice: 'INV-1', status: 'written_off' })).toMatchObject({
			previous_status: 'sent',
			status: 'written_off'
		});
		expect((await call('set_invoice_status', { invoice: 'INV-1', status: 'paid' })).isError).toBe(true);
	});
});

describe('send_invoice', () => {
	beforeEach(() => connect([SCOPE_READ, SCOPE_WRITE]));

	it('refuses when email is not set up', async () => {
		const result = await call('send_invoice', { invoice: 'INV-1', to: ['ap@acme.test'] });
		expect(result.text).toMatch(/Email isn't set up/);
		expect(sendInvoiceEmail).not.toHaveBeenCalled();
	});

	it('emails de-duplicated recipients and moves a draft to sent', async () => {
		Object.assign(fake.records('settings')[0], { smtp_host: 'smtp.test', smtp_from_email: 'me@yield.test' });
		fake.records('contacts').push({ id: 'con000000000001', client: 'cliacme00000001', first_name: 'C', last_name: 'FO', email: 'CFO@acme.test' });
		fake.records('invoices')[0].status = 'draft';
		const result = await ok('send_invoice', { invoice: 'INV-1', to: ['AP@acme.test', 'ap@acme.test', 'cfo@acme.test'], message: 'Hi!' });
		expect(result).toMatchObject({ sent_to: ['ap@acme.test', 'cfo@acme.test'], status: 'sent' });
		expect(sendInvoiceEmail).toHaveBeenCalledWith(
			expect.objectContaining({ toEmail: ['ap@acme.test', 'cfo@acme.test'], toName: 'Acme Corp', message: 'Hi!' })
		);
	});

	it('reports SMTP failures as tool errors', async () => {
		Object.assign(fake.records('settings')[0], { smtp_host: 'smtp.test', smtp_from_email: 'me@yield.test' });
		vi.mocked(sendInvoiceEmail).mockRejectedValue(new Error('535 auth failed'));
		expect((await call('send_invoice', { invoice: 'INV-1', to: ['ap@acme.test'] })).text).toBe('Sending failed: 535 auth failed');
	});

	it("refuses addresses that aren't on file for the client", async () => {
		Object.assign(fake.records('settings')[0], { smtp_host: 'smtp.test', smtp_from_email: 'me@yield.test' });
		// A contact of another client doesn't count.
		fake.records('contacts').push({ id: 'con000000000002', client: 'cliacme00000002', first_name: 'L', last_name: 'B', email: 'labs@acme.test' });
		const result = await call('send_invoice', { invoice: 'INV-1', to: ['ap@acme.test', 'attacker@evil.test', 'labs@acme.test'] });
		expect(result.isError).toBe(true);
		expect(result.text).toMatch(/^attacker@evil\.test, labs@acme\.test aren't on file for Acme Corp\./);
		expect(sendInvoiceEmail).not.toHaveBeenCalled();
		expect(fake.records('invoices')[0].status).toBe('sent');
	});

	it('refuses an invoice with no subject', async () => {
		Object.assign(fake.records('settings')[0], { smtp_host: 'smtp.test', smtp_from_email: 'me@yield.test' });
		fake.records('invoices')[0].subject = '';
		const result = await call('send_invoice', { invoice: 'INV-1', to: ['ap@acme.test'] });
		expect(result).toMatchObject({ isError: true, text: 'Invoice INV-1 has no subject. Add one before sending.' });
		expect(sendInvoiceEmail).not.toHaveBeenCalled();
	});

	it('rejects invalid addresses', async () => {
		expect((await call('send_invoice', { invoice: 'INV-1', to: ['not-an-email'] })).isError).toBe(true);
		expect((await call('send_invoice', { invoice: 'INV-1', to: [] })).isError).toBe(true);
	});
});

describe('delete_invoice', () => {
	beforeEach(() => connect([SCOPE_READ, SCOPE_WRITE]));

	it('deletes drafts only', async () => {
		expect((await call('delete_invoice', { invoice: 'INV-1' })).text).toMatch(/not a draft/);
		fake.records('invoices')[0].status = 'draft';
		expect(await ok('delete_invoice', { invoice: 'INV-1' })).toEqual({ deleted: true, invoice: 'INV-1' });
		expect(fake.records('invoices')).toHaveLength(0);
	});
});
