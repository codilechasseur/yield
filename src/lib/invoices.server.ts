/**
 * Invoice operations shared by the app's form actions and the MCP tools, so a
 * payment recorded from Claude follows exactly the same rules (balance
 * checks, status changes, activity log) as one recorded in the UI.
 */
import type PocketBase from 'pocketbase';
import type { Invoice, InvoiceItem, InvoiceLogAction, InvoiceStatus, PaymentTerms } from '#lib/types.js';
import { calcSubtotal, calcTotal } from '#lib/pocketbase.js';
import { sendInvoiceEmail, type SmtpSettings } from '#lib/mail.server.js';
import { createWithAutoNumber, advanceCounter } from '#lib/numbering.server.js';
import { changedFields, lineItemsChanged, describeChanges, FIELD_LABELS, type LineItemValues } from '#lib/changes.js';

/** A failure the user can act on; its message is safe to show as-is. */
export class InvoiceOpError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'InvoiceOpError';
	}
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

/** Days until due for each fixed payment term (matches the invoice forms). */
export const TERMS_DAYS: Record<Exclude<PaymentTerms, 'custom' | ''>, number> = {
	upon_receipt: 0,
	net_15: 15,
	net_30: 30,
	net_45: 45,
	net_60: 60
};

/** Today's date (UTC) as YYYY-MM-DD. */
export function todayIso(): string {
	return new Date(Date.now()).toISOString().slice(0, 10);
}

/** `date` (YYYY-MM-DD) plus `days`, as YYYY-MM-DD. */
export function addDays(date: string, days: number): string {
	const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

/** The due date implied by payment terms, or null for custom/unset terms. */
export function dueDateForTerms(issueDate: string, terms: PaymentTerms | string): string | null {
	const days = TERMS_DAYS[terms as keyof typeof TERMS_DAYS];
	return days === undefined ? null : addDays(issueDate, days);
}

/** Round to cents. */
export function money(n: number): number {
	return Math.round(n * 100) / 100;
}

export interface InvoiceAmounts {
	subtotal: number;
	tax: number;
	total: number;
	paid: number;
	balance: number;
}

/** Subtotal, tax, total, amount paid and remaining balance, rounded to cents. */
export function invoiceAmounts(
	invoice: Pick<Invoice, 'tax_percent' | 'paid_amount'>,
	items: Pick<InvoiceItem, 'quantity' | 'unit_price'>[]
): InvoiceAmounts {
	const subtotal = calcSubtotal(items);
	const total = money(calcTotal(subtotal, invoice.tax_percent ?? 0));
	const paid = money(invoice.paid_amount ?? 0);
	return {
		subtotal: money(subtotal),
		tax: money(total - subtotal),
		total,
		paid,
		balance: Math.max(0, money(total - paid))
	};
}

/**
 * Whether an invoice is past due: already marked overdue, or still "sent"
 * after its due date (the background sweep only marks overdue twice a day).
 */
export function isPastDue(invoice: Pick<Invoice, 'status' | 'due_date'>, today: string): boolean {
	if (invoice.status === 'overdue') return true;
	return invoice.status === 'sent' && !!invoice.due_date && invoice.due_date.slice(0, 10) < today;
}

// ── Operations ───────────────────────────────────────────────────────────────

/** Appends an entry to an invoice's activity log. */
export async function logInvoiceEvent(
	pb: PocketBase,
	invoiceId: string,
	action: InvoiceLogAction,
	detail: string
): Promise<void> {
	await pb.collection('invoice_logs').create({
		invoice: invoiceId,
		action,
		detail,
		occurred_at: new Date(Date.now()).toISOString()
	});
}

/** Header fields of an invoice as stored in PocketBase. */
export interface InvoiceFields {
	client: string;
	subject: string;
	issue_date: string;
	due_date: string;
	payment_terms: string;
	status: string;
	tax_percent: number;
	notes: string;
}

/**
 * Creates an invoice with its line items, logs it and advances the number
 * counter. With `autoNumber`, `number` is a suggestion: if it was taken in the
 * meantime the next free number is used. Otherwise `number` is used as given
 * (a clash surfaces as PocketBase's unique-index error).
 */
export async function createInvoice(
	pb: PocketBase,
	fields: InvoiceFields,
	items: LineItemValues[],
	number: string,
	opts: { autoNumber: boolean; settings: SmtpSettings | null }
): Promise<{ id: string; number: string }> {
	const create = (n: string) => pb.collection('invoices').create<Invoice>({ ...fields, number: n });
	const { record, number: used } = opts.autoNumber
		? await createWithAutoNumber(pb, 'invoice', opts.settings, number, create)
		: { record: await create(number), number };

	for (const item of items) {
		await pb.collection('invoice_items').create({
			invoice: record.id,
			description: item.description,
			quantity: item.quantity,
			unit_price: item.unit_price
		});
	}

	await logInvoiceEvent(pb, record.id, 'invoice_created', 'Invoice created').catch(() => { /* non-critical */ });
	await advanceCounter(pb, 'invoice', opts.settings, used);
	return { id: record.id, number: used };
}

/**
 * Applies edits to an invoice's header fields and, when `items` is given,
 * replaces its line items. Only fields present in `fields` are compared and
 * saved. Logs one "edited" entry naming what changed and returns those names.
 */
export async function updateInvoice(
	pb: PocketBase,
	invoiceId: string,
	fields: Partial<InvoiceFields & { number: string }>,
	items?: LineItemValues[]
): Promise<string[]> {
	const submitted = Object.fromEntries(
		Object.entries(fields).filter(([, v]) => v !== undefined)
	) as Record<string, unknown>;

	const [current, existing] = await Promise.all([
		pb.collection('invoices').getOne<Invoice>(invoiceId),
		pb.collection('invoice_items').getFullList<InvoiceItem>({
			filter: pb.filter('invoice = {:id}', { id: invoiceId }),
			sort: 'created'
		})
	]);
	const changed = changedFields(current as unknown as Record<string, unknown>, submitted, ['issue_date', 'due_date']);
	const itemsChanged = items !== undefined && lineItemsChanged(existing, items);

	if (changed.length) await pb.collection('invoices').update(invoiceId, submitted);

	if (itemsChanged) {
		await Promise.all(existing.map((i) => pb.collection('invoice_items').delete(i.id)));
		for (const item of items) {
			await pb.collection('invoice_items').create({
				invoice: invoiceId,
				description: item.description,
				quantity: item.quantity,
				unit_price: item.unit_price
			});
		}
	}

	const changes = changed.map((key) => FIELD_LABELS[key] ?? key);
	if (itemsChanged) changes.push('line items');
	if (changes.length) {
		await logInvoiceEvent(pb, invoiceId, 'edited', describeChanges(changes)).catch(() => { /* non-critical */ });
	}
	return changes;
}

export interface PaymentResult extends InvoiceAmounts {
	status: InvoiceStatus;
	previousStatus: InvoiceStatus;
}

/**
 * Records a payment against an invoice. Refuses amounts that aren't positive
 * or exceed the remaining balance; marks the invoice paid once it's covered.
 */
export async function recordPayment(
	pb: PocketBase,
	invoiceId: string,
	amount: number,
	note = ''
): Promise<PaymentResult> {
	if (!Number.isFinite(amount) || amount <= 0) throw new InvoiceOpError('Enter a valid payment amount');

	const [inv, items] = await Promise.all([
		pb.collection('invoices').getOne<Invoice>(invoiceId, { fields: 'paid_amount,tax_percent,status' }),
		pb.collection('invoice_items').getFullList<InvoiceItem>({
			filter: pb.filter('invoice = {:id}', { id: invoiceId }),
			fields: 'quantity,unit_price'
		})
	]);

	const before = invoiceAmounts(inv, items);
	if (amount > before.balance + 0.001) throw new InvoiceOpError('Payment amount exceeds remaining balance');

	const paid = money(before.paid + amount);
	const status: InvoiceStatus = paid >= before.total - 0.001 ? 'paid' : inv.status;

	await pb.collection('invoices').update(invoiceId, { paid_amount: paid, status });
	await logInvoiceEvent(
		pb,
		invoiceId,
		'payment_recorded',
		note ? `Payment of ${amount} recorded — ${note}` : `Payment of ${amount} recorded`
	);
	if (status === 'paid' && inv.status !== 'paid') {
		await logInvoiceEvent(pb, invoiceId, 'status_changed', `${inv.status} → paid`);
	}

	return { ...invoiceAmounts({ tax_percent: inv.tax_percent, paid_amount: paid }, items), status, previousStatus: inv.status };
}

/** Sets an invoice's status, logging the transition when it changes. */
export async function setInvoiceStatus(
	pb: PocketBase,
	invoiceId: string,
	status: InvoiceStatus
): Promise<{ from: InvoiceStatus; to: InvoiceStatus }> {
	const current = await pb.collection('invoices').getOne<Invoice>(invoiceId, { fields: 'status' });
	const from = current.status;
	await pb.collection('invoices').update(invoiceId, { status });
	if (from !== status) await logInvoiceEvent(pb, invoiceId, 'status_changed', `${from} → ${status}`);
	return { from, to: status };
}

/**
 * Emails the invoice PDF to `recipients`, logs the send and moves a draft to
 * "sent". Recipient selection is the caller's job — this never falls back to
 * the client's address.
 */
export async function emailInvoice(
	pb: PocketBase,
	invoiceId: string,
	recipients: string[],
	toName: string,
	message?: string
): Promise<{ markedSent: boolean }> {
	if (recipients.length === 0) throw new InvoiceOpError('No recipients specified.');
	// Subjects are required (the email subject and PDF use them); older and
	// quick-added drafts may lack one, so check here, where every send passes.
	const invoice = await pb.collection('invoices').getOne<Invoice>(invoiceId, { fields: 'number,subject' });
	if (!invoice.subject?.trim()) {
		throw new InvoiceOpError(`Invoice ${invoice.number} has no subject. Add one before sending.`);
	}
	await sendInvoiceEmail({
		pb,
		invoiceId,
		toEmail: recipients.length === 1 ? recipients[0] : recipients,
		toName,
		message
	});
	await logInvoiceEvent(pb, invoiceId, 'email_sent', `Invoice emailed to ${recipients.join(', ')}`);

	const current = await pb.collection('invoices').getOne<Invoice>(invoiceId, { fields: 'status' });
	if (current.status !== 'draft') return { markedSent: false };
	await pb.collection('invoices').update(invoiceId, { status: 'sent' });
	await logInvoiceEvent(pb, invoiceId, 'status_changed', 'draft → sent');
	return { markedSent: true };
}

/** Deletes an invoice, but only while it's a draft (never one a client has seen). */
/**
 * Deletes an invoice that never left draft: never emailed, never given another
 * status, no payments. Checking the history, not just the status, stops a
 * sent invoice being set back to draft and then deleted.
 */
export async function deleteDraftInvoice(pb: PocketBase, invoiceId: string): Promise<void> {
	const current = await pb.collection('invoices').getOne<Invoice>(invoiceId, { fields: 'status,number,paid_amount' });
	if (current.status !== 'draft') {
		throw new InvoiceOpError(
			`Invoice ${current.number} is ${current.status}, not a draft. Only drafts can be deleted this way; delete it in Yield if you're sure.`
		);
	}
	const history = await pb.collection('invoice_logs').getList(1, 1, {
		filter: pb.filter(
			'invoice = {:id} && (action = "email_sent" || action = "payment_recorded" || action = "status_changed")',
			{ id: invoiceId }
		),
		fields: 'id'
	});
	if (history.totalItems > 0 || (current.paid_amount ?? 0) > 0) {
		throw new InvoiceOpError(
			`Invoice ${current.number} has been sent, paid or had its status changed before, so it can't be deleted this way; delete it in Yield if you're sure.`
		);
	}
	await pb.collection('invoices').delete(invoiceId);
}
