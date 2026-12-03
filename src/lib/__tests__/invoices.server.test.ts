import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('$lib/mail.server.js', () => ({ sendInvoiceEmail: vi.fn() }));

import { sendInvoiceEmail, type SmtpSettings } from '$lib/mail.server.js';
import {
	InvoiceOpError,
	TERMS_DAYS,
	addDays,
	createInvoice,
	deleteDraftInvoice,
	dueDateForTerms,
	emailInvoice,
	invoiceAmounts,
	isPastDue,
	logInvoiceEvent,
	money,
	recordPayment,
	setInvoiceStatus,
	todayIso,
	updateInvoice,
	type InvoiceFields
} from '../invoices.server.js';
import { FakePocketBase } from './fake-pb.js';

const T0 = Date.parse('2026-12-03T15:30:00Z');
let fake: FakePocketBase;

beforeEach(() => {
	fake = new FakePocketBase();
	vi.mocked(sendInvoiceEmail).mockReset();
});
afterEach(() => vi.restoreAllMocks());

const logs = () => fake.records('invoice_logs').map((l) => `${l.action}: ${l.detail}`);

function seedInvoice(overrides: Record<string, unknown> = {}, items: [number, number][] = [[10, 100]]) {
	const id = (overrides.id as string) ?? 'inv000000000001';
	fake.records('invoices').push({
		id,
		number: 'INV-1',
		client: 'cli000000000001',
		subject: 'Website',
		status: 'sent',
		issue_date: '2026-11-01 00:00:00.000Z',
		due_date: '2026-12-01 00:00:00.000Z',
		payment_terms: 'net_30',
		tax_percent: 13,
		paid_amount: 0,
		notes: '',
		created: '2026-11-01 00:00:00.000Z',
		...overrides
	});
	items.forEach(([quantity, unit_price], i) =>
		fake.records('invoice_items').push({
			id: `itm${id.slice(3, 14)}${i}`.slice(0, 15),
			invoice: id,
			description: `Item ${i + 1}`,
			quantity,
			unit_price,
			created: `2026-11-01 00:00:0${i}.000Z`
		})
	);
	return id;
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

describe('todayIso', () => {
	it('is the UTC date', () => {
		vi.spyOn(Date, 'now').mockReturnValue(T0);
		expect(todayIso()).toBe('2026-12-03');
	});
});

describe('addDays / dueDateForTerms', () => {
	it('crosses month, year and leap-day boundaries', () => {
		expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
		expect(addDays('2026-12-15', 30)).toBe('2027-01-14');
		expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
		expect(addDays('2026-11-01 00:00:00.000Z', 0)).toBe('2026-11-01');
	});

	it('derives the due date from each fixed term', () => {
		for (const [terms, days] of Object.entries(TERMS_DAYS)) {
			expect(dueDateForTerms('2026-12-01', terms)).toBe(addDays('2026-12-01', days));
		}
		expect(dueDateForTerms('2026-12-01', 'upon_receipt')).toBe('2026-12-01');
	});

	it('has no due date for custom or unknown terms', () => {
		expect(dueDateForTerms('2026-12-01', 'custom')).toBeNull();
		expect(dueDateForTerms('2026-12-01', '')).toBeNull();
		expect(dueDateForTerms('2026-12-01', 'net_90')).toBeNull();
	});
});

describe('money', () => {
	it('rounds to cents', () => {
		expect(money(0.1 + 0.2)).toBe(0.3);
		expect(money(12.345678)).toBe(12.35);
		expect(money(-3.333)).toBe(-3.33);
		expect(money(0)).toBe(0);
	});
});

describe('invoiceAmounts', () => {
	it('computes subtotal, tax, total, paid and balance', () => {
		expect(invoiceAmounts({ tax_percent: 13, paid_amount: 100 }, [{ quantity: 3, unit_price: 33.33 }])).toEqual({
			subtotal: 99.99,
			tax: 13,
			total: 112.99,
			paid: 100,
			balance: 12.99
		});
	});

	it('handles no items, missing tax and missing payments', () => {
		expect(invoiceAmounts({ tax_percent: undefined as unknown as number, paid_amount: undefined as unknown as number }, [])).toEqual({
			subtotal: 0,
			tax: 0,
			total: 0,
			paid: 0,
			balance: 0
		});
	});

	it('never reports a negative balance', () => {
		expect(invoiceAmounts({ tax_percent: 0, paid_amount: 150 }, [{ quantity: 1, unit_price: 100 }]).balance).toBe(0);
	});
});

describe('isPastDue', () => {
	const today = '2026-12-03';
	it('counts invoices marked overdue', () => {
		expect(isPastDue({ status: 'overdue', due_date: '' }, today)).toBe(true);
	});

	it('counts sent invoices whose due date has passed', () => {
		expect(isPastDue({ status: 'sent', due_date: '2026-12-02 00:00:00.000Z' }, today)).toBe(true);
	});

	it('does not count invoices due today, without a due date, or not awaiting payment', () => {
		expect(isPastDue({ status: 'sent', due_date: '2026-12-03 00:00:00.000Z' }, today)).toBe(false);
		expect(isPastDue({ status: 'sent', due_date: '' }, today)).toBe(false);
		for (const status of ['draft', 'paid', 'written_off'] as const) {
			expect(isPastDue({ status, due_date: '2026-01-01' }, today)).toBe(false);
		}
	});
});

// ── Operations ───────────────────────────────────────────────────────────────

describe('logInvoiceEvent', () => {
	it('records the action with a timestamp', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(T0);
		await logInvoiceEvent(fake.asPb(), 'inv000000000001', 'edited', 'Updated subject');
		expect(fake.records('invoice_logs')[0]).toMatchObject({
			invoice: 'inv000000000001',
			action: 'edited',
			detail: 'Updated subject',
			occurred_at: '2026-12-03 15:30:00.000Z'
		});
	});
});

describe('createInvoice', () => {
	const fields: InvoiceFields = {
		client: 'cli000000000001',
		subject: 'Design',
		issue_date: '2026-12-03',
		due_date: '2027-01-02',
		payment_terms: 'net_30',
		status: 'draft',
		tax_percent: 13,
		notes: ''
	};
	const items = [
		{ description: 'Design', quantity: 2, unit_price: 50 },
		{ description: 'Hosting', quantity: 1, unit_price: 20 }
	];

	it('creates the invoice, its items and a log entry', async () => {
		const created = await createInvoice(fake.asPb(), fields, items, 'INV-7', { autoNumber: false, settings: null });
		expect(created.number).toBe('INV-7');
		expect(fake.records('invoices')[0]).toMatchObject({ id: created.id, number: 'INV-7', subject: 'Design', status: 'draft' });
		expect(fake.records('invoice_items').map((i) => [i.invoice, i.description, i.quantity, i.unit_price])).toEqual([
			[created.id, 'Design', 2, 50],
			[created.id, 'Hosting', 1, 20]
		]);
		expect(logs()).toEqual(['invoice_created: Invoice created']);
	});

	it('takes the next free number when an automatic one was taken meanwhile', async () => {
		seedInvoice({ number: 'INV-7' });
		const created = await createInvoice(fake.asPb(), fields, items, 'INV-7', { autoNumber: true, settings: null });
		expect(created.number).not.toBe('INV-7');
		expect(fake.records('invoices').filter((i) => i.number === created.number)).toHaveLength(1);
	});

	it('refuses a number the user chose that is already taken', async () => {
		seedInvoice({ number: 'INV-7' });
		await expect(createInvoice(fake.asPb(), fields, items, 'INV-7', { autoNumber: false, settings: null })).rejects.toMatchObject({
			status: 400
		});
		expect(fake.records('invoice_items')).toHaveLength(1); // only the seeded invoice's item
	});

	it('advances the configured number counter', async () => {
		fake.records('settings').push({ id: 'set000000000001' });
		const settings = { id: 'set000000000001', invoice_number_format: 'INV-{number}', invoice_next_number: 7 } as SmtpSettings;
		await createInvoice(fake.asPb(), fields, items, 'INV-7', { autoNumber: true, settings });
		expect(fake.records('settings')[0].invoice_next_number).toBe(8);
	});

	it('still succeeds when logging fails', async () => {
		fake.fail('invoice_logs', 'create');
		await expect(createInvoice(fake.asPb(), fields, [], 'INV-1', { autoNumber: false, settings: null })).resolves.toMatchObject({
			number: 'INV-1'
		});
	});
});

describe('updateInvoice', () => {
	it('changes nothing and logs nothing when values are unchanged', async () => {
		const id = seedInvoice();
		const changes = await updateInvoice(
			fake.asPb(),
			id,
			{ subject: 'Website', issue_date: '2026-11-01', tax_percent: 13, notes: undefined },
			[{ description: 'Item 1', quantity: 10, unit_price: 100 }]
		);
		expect(changes).toEqual([]);
		expect(fake.calls.some((c) => c.method === 'update')).toBe(false);
		expect(logs()).toEqual([]);
	});

	it('saves only the submitted header fields and logs them', async () => {
		const id = seedInvoice();
		const changes = await updateInvoice(fake.asPb(), id, { subject: 'Website v2', due_date: '2026-12-15' });
		expect(changes).toEqual(['subject', 'due date']);
		expect(fake.records('invoices')[0]).toMatchObject({ subject: 'Website v2', due_date: '2026-12-15 00:00:00.000Z', tax_percent: 13 });
		expect(fake.records('invoice_items')).toHaveLength(1);
		expect(logs()).toEqual(['edited: Updated subject and due date']);
	});

	it('replaces line items when they changed', async () => {
		const id = seedInvoice({}, [[1, 10], [2, 20]]);
		const changes = await updateInvoice(fake.asPb(), id, {}, [{ description: 'Retainer', quantity: 1, unit_price: 500 }]);
		expect(changes).toEqual(['line items']);
		expect(fake.records('invoice_items').map((i) => [i.description, i.unit_price])).toEqual([['Retainer', 500]]);
	});

	it('leaves line items alone when none are passed', async () => {
		const id = seedInvoice({}, [[1, 10]]);
		await updateInvoice(fake.asPb(), id, { notes: 'Thanks' });
		expect(fake.records('invoice_items')).toHaveLength(1);
	});

	it('fails for a missing invoice', async () => {
		await expect(updateInvoice(fake.asPb(), 'missing00000000', { subject: 'x' })).rejects.toMatchObject({ status: 404 });
	});
});

describe('recordPayment', () => {
	// 10 × 100 + 13% tax = 1130
	it('records a partial payment without changing the status', async () => {
		const id = seedInvoice();
		const result = await recordPayment(fake.asPb(), id, 130, 'E-transfer');
		expect(result).toMatchObject({ total: 1130, paid: 130, balance: 1000, status: 'sent', previousStatus: 'sent' });
		expect(fake.records('invoices')[0]).toMatchObject({ paid_amount: 130, status: 'sent' });
		expect(logs()).toEqual(['payment_recorded: Payment of 130 recorded — E-transfer']);
	});

	it('marks the invoice paid once covered', async () => {
		const id = seedInvoice({ status: 'overdue', paid_amount: 130 });
		const result = await recordPayment(fake.asPb(), id, 1000);
		expect(result).toMatchObject({ paid: 1130, balance: 0, status: 'paid', previousStatus: 'overdue' });
		expect(logs()).toEqual(['payment_recorded: Payment of 1000 recorded', 'status_changed: overdue → paid']);
	});

	it('tolerates floating-point noise on the final payment', async () => {
		const id = seedInvoice({ tax_percent: 0 }, [[3, 0.1]]);
		expect((await recordPayment(fake.asPb(), id, 0.3)).status).toBe('paid');
	});

	it('refuses an amount above the balance', async () => {
		const id = seedInvoice({ paid_amount: 1000 });
		await expect(recordPayment(fake.asPb(), id, 131)).rejects.toThrow(new InvoiceOpError('Payment amount exceeds remaining balance'));
		expect(fake.records('invoices')[0].paid_amount).toBe(1000);
	});

	it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('refuses an amount of %s', async (amount) => {
		const id = seedInvoice();
		await expect(recordPayment(fake.asPb(), id, amount)).rejects.toThrow(InvoiceOpError);
		expect(fake.calls).toHaveLength(0);
	});
});

describe('setInvoiceStatus', () => {
	it('updates and logs a transition', async () => {
		const id = seedInvoice({ status: 'draft' });
		expect(await setInvoiceStatus(fake.asPb(), id, 'sent')).toEqual({ from: 'draft', to: 'sent' });
		expect(fake.records('invoices')[0].status).toBe('sent');
		expect(logs()).toEqual(['status_changed: draft → sent']);
	});

	it('does not log when the status is unchanged', async () => {
		const id = seedInvoice({ status: 'sent' });
		await setInvoiceStatus(fake.asPb(), id, 'sent');
		expect(logs()).toEqual([]);
	});
});

describe('emailInvoice', () => {
	it.each(['', '   ', undefined])('refuses an invoice without a subject (%j)', async (subject) => {
		const id = seedInvoice({ status: 'draft', subject });
		await expect(emailInvoice(fake.asPb(), id, ['ap@acme.test'], 'Acme')).rejects.toThrow(
			'Invoice INV-1 has no subject. Add one before sending.'
		);
		expect(sendInvoiceEmail).not.toHaveBeenCalled();
		expect(fake.records('invoices')[0].status).toBe('draft');
		expect(logs()).toEqual([]);
	});

	it('sends to one recipient, logs it and moves a draft to sent', async () => {
		const id = seedInvoice({ status: 'draft' });
		expect(await emailInvoice(fake.asPb(), id, ['ap@acme.test'], 'Acme', 'Hi')).toEqual({ markedSent: true });
		expect(sendInvoiceEmail).toHaveBeenCalledWith(
			expect.objectContaining({ invoiceId: id, toEmail: 'ap@acme.test', toName: 'Acme', message: 'Hi' })
		);
		expect(fake.records('invoices')[0].status).toBe('sent');
		expect(logs()).toEqual(['email_sent: Invoice emailed to ap@acme.test', 'status_changed: draft → sent']);
	});

	it('passes several recipients as a list and leaves a sent invoice alone', async () => {
		const id = seedInvoice({ status: 'overdue' });
		expect(await emailInvoice(fake.asPb(), id, ['a@x.test', 'b@x.test'], 'X')).toEqual({ markedSent: false });
		expect(vi.mocked(sendInvoiceEmail).mock.calls[0][0].toEmail).toEqual(['a@x.test', 'b@x.test']);
		expect(fake.records('invoices')[0].status).toBe('overdue');
	});

	it('requires a recipient', async () => {
		await expect(emailInvoice(fake.asPb(), 'inv000000000001', [], 'X')).rejects.toThrow(InvoiceOpError);
		expect(sendInvoiceEmail).not.toHaveBeenCalled();
	});

	it('logs nothing when sending fails', async () => {
		const id = seedInvoice({ status: 'draft' });
		vi.mocked(sendInvoiceEmail).mockRejectedValue(new Error('SMTP refused'));
		await expect(emailInvoice(fake.asPb(), id, ['a@x.test'], 'X')).rejects.toThrow('SMTP refused');
		expect(logs()).toEqual([]);
		expect(fake.records('invoices')[0].status).toBe('draft');
	});
});

describe('deleteDraftInvoice', () => {
	it('deletes a draft', async () => {
		const id = seedInvoice({ status: 'draft' });
		await deleteDraftInvoice(fake.asPb(), id);
		expect(fake.records('invoices')).toHaveLength(0);
	});

	it.each(['sent', 'paid', 'overdue', 'written_off'])('refuses a %s invoice', async (status) => {
		const id = seedInvoice({ status });
		await expect(deleteDraftInvoice(fake.asPb(), id)).rejects.toThrow(/not a draft/);
		expect(fake.records('invoices')).toHaveLength(1);
	});

	it.each(['email_sent', 'payment_recorded', 'status_changed'])('refuses a draft with a %s log entry', async (action) => {
		const id = seedInvoice({ status: 'draft' });
		fake.records('invoice_logs').push({ id: 'log000000000001', invoice: id, action, detail: '' });
		await expect(deleteDraftInvoice(fake.asPb(), id)).rejects.toThrow(/has been sent, paid or had its status changed/);
		expect(fake.records('invoices')).toHaveLength(1);
	});

	it('refuses a draft with a paid amount', async () => {
		const id = seedInvoice({ status: 'draft', paid_amount: 50 });
		await expect(deleteDraftInvoice(fake.asPb(), id)).rejects.toThrow(/has been sent, paid/);
	});

	it('still deletes a draft whose only history is creation, edits and notes', async () => {
		const id = seedInvoice({ status: 'draft' });
		fake.records('invoice_logs').push(
			{ id: 'log000000000001', invoice: id, action: 'invoice_created', detail: '' },
			{ id: 'log000000000002', invoice: id, action: 'edited', detail: '' },
			{ id: 'log000000000003', invoice: id, action: 'note', detail: '' }
		);
		await deleteDraftInvoice(fake.asPb(), id);
		expect(fake.records('invoices')).toHaveLength(0);
	});
});
