import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { Client } from '$lib/types.js';
import { InvoiceOpError } from '../invoices.server.js';
import {
	emailsOnFile,
	MCP_PAGE_SIZE,
	buildOverview,
	clientTotals,
	currencyOf,
	dateOnly,
	getClientDetail,
	getInvoiceDetail,
	getOverview,
	listClients,
	listInvoices,
	pickClientMatch,
	plain,
	reportedAmounts,
	resolveClient,
	resolveInvoice,
	schedule,
	summarizeInvoice,
	type InvoiceWithRelations
} from '../mcp-data.server.js';
import { FakePocketBase } from './fake-pb.js';

const ORIGIN = 'https://yield.example.com';
const TODAY = '2026-12-03';

let fake: FakePocketBase;
beforeEach(() => {
	fake = new FakePocketBase();
});
afterEach(() => vi.restoreAllMocks());

const client = (id: string, name: string, extra: Partial<Client> = {}) =>
	({ id, name, email: '', address: '', currency: 'CAD', harvest_id: '', default_hourly_rate: 0, archived: false, created: '', updated: '', ...extra }) as Client;

/** An invoice of `amount` (one line, no tax) with client + items expanded. */
function inv(id: string, fields: Partial<InvoiceWithRelations> & { amount?: number; cur?: string } = {}): InvoiceWithRelations {
	const { amount = 100, cur = 'CAD', ...rest } = fields;
	return {
		id,
		number: id.toUpperCase(),
		client: 'c1',
		subject: '',
		issue_date: '2026-11-01 00:00:00.000Z',
		due_date: '2026-12-01 00:00:00.000Z',
		payment_terms: 'net_30',
		status: 'sent',
		tax_percent: 0,
		paid_amount: 0,
		notes: '',
		created: '',
		updated: '',
		expand: {
			client: client('c1', 'Acme', { currency: cur }),
			invoice_items_via_invoice: [{ id: `${id}-i`, invoice: id, description: 'Work', quantity: 1, unit_price: amount, created: '', updated: '' }]
		},
		...rest
	} as InvoiceWithRelations;
}

/** Seeds clients, invoices and items into the fake. */
function seed() {
	fake.records('clients').push(
		{ id: 'cliacme00000001', name: 'Acme Corp', email: 'ap@acme.test', currency: 'USD', default_hourly_rate: 120, archived: false },
		{ id: 'cliacme00000002', name: 'Acme Labs', email: '', currency: 'CAD', archived: false },
		{ id: 'clibeta00000001', name: 'Beta Co', email: 'hi@beta.test', currency: '', archived: true, address: '<p>1 Main St</p><p>Toronto</p>' }
	);
	const rows: [string, string, string, string, string, number, number][] = [
		// id, number, client, status, due, amount, paid
		['inv000000000001', 'INV-1', 'cliacme00000001', 'sent', '2026-11-15', 1000, 0], // past due
		['inv000000000002', 'INV-2', 'cliacme00000001', 'overdue', '2026-10-01', 500, 100],
		['inv000000000003', 'INV-3', 'cliacme00000002', 'sent', '2026-12-31', 300, 0], // not yet due
		['inv000000000004', 'INV-4', 'cliacme00000002', 'draft', '2026-12-31', 50, 0],
		['inv000000000005', 'INV-5', 'clibeta00000001', 'paid', '2026-06-01', 200, 0] // marked paid by hand
	];
	rows.forEach(([id, number, cli, status, due, amount, paid], i) => {
		fake.records('invoices').push({
			id,
			number,
			client: cli,
			subject: `Job ${i + 1}`,
			status,
			issue_date: `2026-0${i + 1}-01 00:00:00.000Z`,
			due_date: `${due} 00:00:00.000Z`,
			payment_terms: 'net_30',
			tax_percent: 0,
			paid_amount: paid,
			notes: i === 0 ? '<p>Thanks &amp; regards</p>' : '',
			created: `2026-0${i + 1}-01 00:00:00.000Z`
		});
		fake.records('invoice_items').push({
			id: `itm00000000000${i + 1}`,
			invoice: id,
			description: i === 0 ? '<p>Design <strong>work</strong></p>' : 'Work',
			quantity: 1,
			unit_price: amount,
			created: '2026-01-01 00:00:00.000Z'
		});
	});
}

// ── Formatting helpers ───────────────────────────────────────────────────────

describe('plain / dateOnly / currencyOf', () => {
	it('turns rich text into plain text and trims plain text', () => {
		expect(plain('<p>Design &amp; build</p><p>Phase 2</p>')).toBe('Design & build\nPhase 2');
		expect(plain('  12 Main St\nToronto  ')).toBe('12 Main St\nToronto');
		expect(plain(null)).toBe('');
		expect(plain('')).toBe('');
	});

	it('reduces PocketBase dates to YYYY-MM-DD', () => {
		expect(dateOnly('2026-09-30 00:00:00.000Z')).toBe('2026-09-30');
		expect(dateOnly('')).toBeNull();
		expect(dateOnly(undefined)).toBeNull();
	});

	it("uses the client's currency, else USD", () => {
		expect(currencyOf(client('c', 'x', { currency: 'EUR' }))).toBe('EUR');
		expect(currencyOf(client('c', 'x', { currency: '' }))).toBe('USD');
		expect(currencyOf(null)).toBe('USD');
	});
});

describe('reportedAmounts / summarizeInvoice', () => {
	it('treats invoices marked paid as settled even without a recorded payment', () => {
		expect(reportedAmounts(inv('a', { status: 'paid' }))).toMatchObject({ total: 100, paid: 100, balance: 0 });
		expect(reportedAmounts(inv('a', { status: 'sent', paid_amount: 40 }))).toMatchObject({ paid: 40, balance: 60 });
	});

	it('summarizes an invoice with its client, amounts, dates and link', () => {
		expect(summarizeInvoice(inv('a', { paid_amount: 25, cur: 'EUR' }), ORIGIN, TODAY)).toEqual({
			id: 'a',
			number: 'A',
			subject: '',
			client: 'Acme',
			client_id: 'c1',
			status: 'sent',
			past_due: true,
			issue_date: '2026-11-01',
			due_date: '2026-12-01',
			currency: 'EUR',
			total: 100,
			paid: 25,
			balance: 75,
			url: `${ORIGIN}/invoices/a`
		});
	});

	it('copes with missing expansions', () => {
		const bare = { ...inv('a'), expand: undefined };
		expect(summarizeInvoice(bare, ORIGIN, TODAY)).toMatchObject({ client: '', currency: 'USD', total: 0 });
	});
});

// ── schedule ─────────────────────────────────────────────────────────────────

describe('schedule', () => {
	it('derives the due date from fixed terms', () => {
		expect(schedule('2026-12-03', 'net_15', undefined, 'net_30', '')).toEqual({ payment_terms: 'net_15', due_date: '2026-12-18' });
	});

	it('keeps current fixed terms when only the issue date changes', () => {
		expect(schedule('2026-12-10', undefined, undefined, 'net_30', '2027-01-02')).toEqual({
			payment_terms: 'net_30',
			due_date: '2027-01-09'
		});
	});

	it('makes an explicit due date "custom" unless the terms produce it', () => {
		expect(schedule('2026-12-03', undefined, '2026-12-20', 'net_30', '')).toEqual({ payment_terms: 'custom', due_date: '2026-12-20' });
		expect(schedule('2026-12-03', 'net_30', '2027-01-02', 'net_30', '')).toEqual({ payment_terms: 'net_30', due_date: '2027-01-02' });
		expect(schedule('2026-12-03', 'net_15', '2027-01-02', 'net_30', '')).toEqual({ payment_terms: 'custom', due_date: '2027-01-02' });
	});

	it('keeps the current due date for custom terms', () => {
		expect(schedule('2026-12-03', undefined, undefined, 'custom', '2027-02-01')).toEqual({
			payment_terms: 'custom',
			due_date: '2027-02-01'
		});
	});

	it('needs a due date for custom terms with none on record', () => {
		expect(() => schedule('2026-12-03', 'custom', undefined, 'net_30', '')).toThrow(InvoiceOpError);
		expect(() => schedule('2026-12-03', undefined, undefined, '', '')).toThrow(/due_date/);
	});
});

// ── Lookups ──────────────────────────────────────────────────────────────────

describe('pickClientMatch', () => {
	const acmeCorp = client('a1', 'Acme Corp');
	const acmeLabs = client('a2', 'Acme Labs');

	it('prefers an exact, case-insensitive name match', () => {
		expect(pickClientMatch([acmeCorp, acmeLabs], '  acme corp ')).toBe(acmeCorp);
	});

	it('accepts a single partial match', () => {
		expect(pickClientMatch([acmeLabs], 'labs')).toBe(acmeLabs);
	});

	it('prefers the only active client among duplicates', () => {
		const old = client('a3', 'Acme Corp', { archived: true });
		expect(pickClientMatch([old, acmeCorp], 'Acme Corp')).toBe(acmeCorp);
		expect(pickClientMatch([old, acmeLabs], 'acme')).toBe(acmeLabs);
	});

	it('returns an archived client when it is the only match', () => {
		const old = client('a3', 'Old Co', { archived: true });
		expect(pickClientMatch([old], 'Old Co')).toBe(old);
	});

	it('asks which client is meant when several match', () => {
		expect(() => pickClientMatch([acmeCorp, acmeLabs], 'acme')).toThrow(/Several clients match "acme": Acme Corp \(id a1\); Acme Labs \(id a2\)/);
	});

	it('says when nothing matches', () => {
		expect(() => pickClientMatch([], 'Zeta')).toThrow(/No client matches "Zeta"/);
	});
});

describe('resolveClient / resolveInvoice', () => {
	beforeEach(seed);

	it('finds clients by id or name', async () => {
		expect((await resolveClient(fake.asPb(), 'cliacme00000002')).name).toBe('Acme Labs');
		expect((await resolveClient(fake.asPb(), 'acme corp')).id).toBe('cliacme00000001');
		expect((await resolveClient(fake.asPb(), 'beta')).id).toBe('clibeta00000001');
	});

	it('falls back to a name search for id-shaped text that is no id', async () => {
		fake.records('clients').push({ id: 'cli000000000009', name: 'abcdefghijklmno' });
		expect((await resolveClient(fake.asPb(), 'abcdefghijklmno')).id).toBe('cli000000000009');
	});

	it('reports ambiguity and surfaces database failures', async () => {
		await expect(resolveClient(fake.asPb(), 'acme')).rejects.toThrow(InvoiceOpError);
		fake.fail('clients', 'getOne');
		await expect(resolveClient(fake.asPb(), 'cliacme00000001')).rejects.toThrow('db down');
	});

	it('finds invoices by number or id, with the client expanded', async () => {
		expect((await resolveInvoice(fake.asPb(), 'INV-3')).id).toBe('inv000000000003');
		const byId = await resolveInvoice(fake.asPb(), ' inv000000000001 ');
		expect(byId.number).toBe('INV-1');
		expect(byId.expand?.client?.name).toBe('Acme Corp');
	});

	it('says when an invoice does not exist', async () => {
		await expect(resolveInvoice(fake.asPb(), 'INV-404')).rejects.toThrow(/No invoice with number or id "INV-404"/);
		fake.fail('invoices', 'getFirstListItem');
		await expect(resolveInvoice(fake.asPb(), 'INV-1')).rejects.toThrow('db down');
	});
});

// ── Invoices ─────────────────────────────────────────────────────────────────

describe('listInvoices', () => {
	beforeEach(seed);
	const numbers = (r: { invoices: { number: string }[] }) => r.invoices.map((i) => i.number);

	it('lists everything newest first', async () => {
		const result = await listInvoices(fake.asPb(), {}, ORIGIN, TODAY);
		expect(numbers(result)).toEqual(['INV-5', 'INV-4', 'INV-3', 'INV-2', 'INV-1']);
		expect(result).toMatchObject({ page: 1, total_pages: 1, total_invoices: 5 });
	});

	it('includes sent invoices past their due date in "overdue", oldest due first', async () => {
		expect(numbers(await listInvoices(fake.asPb(), { status: 'overdue' }, ORIGIN, TODAY))).toEqual(['INV-2', 'INV-1']);
	});

	it('treats "unpaid" as sent or overdue', async () => {
		expect(numbers(await listInvoices(fake.asPb(), { status: 'unpaid' }, ORIGIN, TODAY)).sort()).toEqual(['INV-1', 'INV-2', 'INV-3']);
	});

	it('filters by stored status, client, text and issue dates', async () => {
		expect(numbers(await listInvoices(fake.asPb(), { status: 'draft' }, ORIGIN, TODAY))).toEqual(['INV-4']);
		const byClient = await listInvoices(fake.asPb(), { client: 'Acme Labs' }, ORIGIN, TODAY);
		expect(byClient.client).toBe('Acme Labs');
		expect(numbers(byClient)).toEqual(['INV-4', 'INV-3']);
		expect(numbers(await listInvoices(fake.asPb(), { query: 'job 2' }, ORIGIN, TODAY))).toEqual(['INV-2']);
		expect(numbers(await listInvoices(fake.asPb(), { query: 'beta' }, ORIGIN, TODAY))).toEqual(['INV-5']);
		expect(numbers(await listInvoices(fake.asPb(), { issuedFrom: '2026-02-01', issuedTo: '2026-03-01' }, ORIGIN, TODAY))).toEqual([
			'INV-3',
			'INV-2'
		]);
	});

	it('pages 20 at a time', async () => {
		for (let i = 10; i < 40; i++) {
			fake.records('invoices').push({ id: `inv0000000000${i}`, number: `X-${i}`, client: 'cliacme00000002', status: 'draft' });
		}
		const page2 = await listInvoices(fake.asPb(), { status: 'draft', page: 2 }, ORIGIN, TODAY);
		expect(page2).toMatchObject({ page: 2, total_pages: 2, total_invoices: 31 });
		expect(page2.invoices).toHaveLength(31 - MCP_PAGE_SIZE);
	});

	it('reports an unknown client instead of listing everything', async () => {
		await expect(listInvoices(fake.asPb(), { client: 'Nobody' }, ORIGIN, TODAY)).rejects.toThrow(InvoiceOpError);
	});
});

describe('getInvoiceDetail', () => {
	beforeEach(seed);

	it('returns amounts, plain-text items and notes, contacts with email and activity', async () => {
		fake.records('contacts').push(
			{ id: 'con000000000001', client: 'cliacme00000001', first_name: 'Ana', last_name: 'Ng', email: 'ana@acme.test', title: 'AP' },
			{ id: 'con000000000002', client: 'cliacme00000001', first_name: 'Bo', last_name: '', email: '' }
		);
		fake.records('invoice_logs').push({ id: 'log000000000001', invoice: 'inv000000000001', action: 'email_sent', detail: 'Sent', occurred_at: '2026-11-02 10:00:00.000Z' });

		const detail = await getInvoiceDetail(fake.asPb(), 'INV-1', ORIGIN, TODAY);
		expect(detail).toMatchObject({
			number: 'INV-1',
			client: { id: 'cliacme00000001', name: 'Acme Corp', email: 'ap@acme.test' },
			currency: 'USD',
			status: 'sent',
			past_due: true,
			subtotal: 1000,
			tax: 0,
			total: 1000,
			balance: 1000,
			notes: 'Thanks & regards',
			items: [{ description: 'Design work', quantity: 1, unit_price: 1000, amount: 1000 }],
			contacts: [{ name: 'Ana Ng', email: 'ana@acme.test', title: 'AP' }],
			recent_activity: [{ date: '2026-11-02', action: 'email_sent', detail: 'Sent' }],
			url: `${ORIGIN}/invoices/inv000000000001`,
			pdf_url: `${ORIGIN}/api/invoice/inv000000000001/pdf`
		});
	});

	it('shows a hand-marked paid invoice as settled', async () => {
		expect(await getInvoiceDetail(fake.asPb(), 'INV-5', ORIGIN, TODAY)).toMatchObject({ status: 'paid', paid: 200, balance: 0 });
	});
});

// ── Clients ──────────────────────────────────────────────────────────────────

describe('listClients', () => {
	beforeEach(seed);

	it('lists active clients by name, with links', async () => {
		const result = await listClients(fake.asPb(), {}, ORIGIN);
		expect(result.clients.map((c) => c.name)).toEqual(['Acme Corp', 'Acme Labs']);
		expect(result.clients[0]).toMatchObject({ email: 'ap@acme.test', default_hourly_rate: 120, url: `${ORIGIN}/clients/cliacme00000001` });
	});

	it('includes archived clients on request and searches name or email', async () => {
		expect((await listClients(fake.asPb(), { includeArchived: true }, ORIGIN)).total_clients).toBe(3);
		expect((await listClients(fake.asPb(), { query: 'beta.test', includeArchived: true }, ORIGIN)).clients.map((c) => c.name)).toEqual([
			'Beta Co'
		]);
		expect((await listClients(fake.asPb(), { query: 'beta' }, ORIGIN)).clients).toEqual([]);
	});
});

describe('clientTotals', () => {
	it('sums outstanding, overdue, paid and draft amounts', () => {
		expect(
			clientTotals(
				[
					inv('a', { status: 'sent', amount: 100, paid_amount: 30 }), // past due
					inv('b', { status: 'sent', amount: 50, due_date: '2027-01-01 00:00:00.000Z' }),
					inv('c', { status: 'paid', amount: 70 }),
					inv('d', { status: 'draft', amount: 20 }),
					inv('e', { status: 'written_off', amount: 999, paid_amount: 5 })
				],
				TODAY
			)
		).toEqual({ outstanding_balance: 120, overdue_balance: 70, paid_total: 100, draft_total: 20, invoice_count: 5 });
	});

	it('is all zeros for no invoices', () => {
		expect(clientTotals([], TODAY)).toEqual({ outstanding_balance: 0, overdue_balance: 0, paid_total: 0, draft_total: 0, invoice_count: 0 });
	});
});

describe('getClientDetail', () => {
	beforeEach(seed);

	it('returns contacts, totals and recent invoices', async () => {
		fake.records('contacts').push({ id: 'con000000000001', client: 'cliacme00000001', first_name: 'Ana', last_name: 'Ng', email: 'ana@acme.test', phone: '555' });
		const detail = await getClientDetail(fake.asPb(), 'Acme Corp', ORIGIN, TODAY);
		expect(detail).toMatchObject({
			name: 'Acme Corp',
			currency: 'USD',
			contacts: [{ name: 'Ana Ng', email: 'ana@acme.test', phone: '555', title: null }],
			totals: { outstanding_balance: 1400, overdue_balance: 1400, invoice_count: 2 }
		});
		expect(detail.recent_invoices.map((i) => i.number)).toEqual(['INV-2', 'INV-1']);
	});

	it('shows archived clients with their address as plain text', async () => {
		expect(await getClientDetail(fake.asPb(), 'clibeta00000001', ORIGIN, TODAY)).toMatchObject({
			archived: true,
			address: '1 Main St\nToronto',
			currency: 'USD'
		});
	});
});

describe('emailsOnFile', () => {
	beforeEach(seed);

	it("collects the client's email and its contacts' emails, lowercased", async () => {
		fake.records('contacts').push(
			{ id: 'con000000000001', client: 'cliacme00000001', email: ' Ana@Acme.test ' },
			{ id: 'con000000000002', client: 'cliacme00000001', email: '' },
			{ id: 'con000000000003', client: 'clibeta00000001', email: 'other@beta.test' }
		);
		const client = fake.records('clients').find((c) => c.id === 'cliacme00000001')!;
		const emails = await emailsOnFile(fake.asPb(), 'cliacme00000001');
		expect([...emails].sort()).toEqual([String(client.email).toLowerCase(), 'ana@acme.test'].filter(Boolean).sort());
	});

	it('is empty for a client with no addresses', async () => {
		fake.records('clients').push({ id: 'clinone00000001', name: 'Nobody', email: '' });
		expect((await emailsOnFile(fake.asPb(), 'clinone00000001')).size).toBe(0);
	});
});

// ── Overview ─────────────────────────────────────────────────────────────────

describe('buildOverview', () => {
	it('groups totals by currency and lists overdue invoices, most overdue first', () => {
		const overview = buildOverview(
			[
				inv('a', { status: 'sent', amount: 100, due_date: '2026-11-30 00:00:00.000Z' }),
				inv('b', { status: 'overdue', amount: 50, cur: 'USD', due_date: '2026-10-01 00:00:00.000Z' }),
				inv('c', { status: 'sent', amount: 10, due_date: '2027-01-01 00:00:00.000Z' }),
				inv('d', { status: 'draft', amount: 7 }),
				inv('e', { status: 'paid', amount: 40, issue_date: '2026-02-01 00:00:00.000Z' }),
				inv('f', { status: 'paid', amount: 99, issue_date: '2025-12-31 00:00:00.000Z' })
			],
			ORIGIN,
			TODAY
		);
		expect(overview.today).toBe(TODAY);
		expect(overview.outstanding).toEqual({ invoice_count: 3, balance_by_currency: { CAD: 110, USD: 50 } });
		expect(overview.overdue).toMatchObject({ invoice_count: 2, balance_by_currency: { CAD: 100, USD: 50 } });
		expect(overview.overdue.invoices.map((i) => [i.number, i.days_overdue])).toEqual([
			['B', 63],
			['A', 3]
		]);
		expect(overview.drafts).toEqual({ invoice_count: 1, total_by_currency: { CAD: 7 } });
		expect(overview.paid_this_year).toEqual({ invoice_count: 1, total_by_currency: { CAD: 40 } });
	});

	it('caps the overdue list and points to list_invoices for the rest', () => {
		const many = Array.from({ length: 25 }, (_, i) => inv(`o${i}`, { status: 'overdue' }));
		const overview = buildOverview(many, ORIGIN, TODAY);
		expect(overview.overdue.invoice_count).toBe(25);
		expect(overview.overdue.invoices).toHaveLength(20);
		expect(overview.overdue).toHaveProperty('more', expect.stringContaining('5 more'));
	});

	it('is empty for a new install', () => {
		expect(buildOverview([], ORIGIN, TODAY)).toMatchObject({
			outstanding: { invoice_count: 0, balance_by_currency: {} },
			overdue: { invoice_count: 0, invoices: [] }
		});
	});
});

describe('getOverview', () => {
	it('reads unpaid invoices and this year’s paid ones', async () => {
		seed();
		fake.records('invoices').push({ id: 'inv000000000099', number: 'OLD', client: 'cliacme00000001', status: 'paid', issue_date: '2025-05-01 00:00:00.000Z' });
		const overview = await getOverview(fake.asPb(), ORIGIN, TODAY);
		expect(overview.outstanding.balance_by_currency).toEqual({ USD: 1400, CAD: 300 });
		expect(overview.overdue.invoices.map((i) => i.number)).toEqual(['INV-2', 'INV-1']);
		expect(overview.paid_this_year).toEqual({ invoice_count: 1, total_by_currency: { USD: 200 } });
	});
});
