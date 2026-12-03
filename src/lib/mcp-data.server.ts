/**
 * Read models for the MCP tools: looking records up from what a person would
 * say ("Acme", "INV-42") and shaping them into compact JSON for an assistant.
 * Money is reported in each client's currency, rounded to cents.
 */
import type PocketBase from 'pocketbase';
import type { Client, Contact, Invoice, InvoiceItem, InvoiceLog, InvoiceStatus, PaymentTerms } from '$lib/types.js';
import { isRichText, richTextToPlainText } from '$lib/rich-text.js';
import { InvoiceOpError, dueDateForTerms, invoiceAmounts, isPastDue, money } from '$lib/invoices.server.js';

export const MCP_PAGE_SIZE = 20;
const RECORD_ID = /^[a-z0-9]{15}$/;
const OVERVIEW_LIST_LIMIT = 20;

export type InvoiceWithRelations = Invoice & {
	expand?: { client?: Client; invoice_items_via_invoice?: InvoiceItem[] };
};

// ── Formatting helpers ───────────────────────────────────────────────────────

/** Plain text for a stored value that may be rich-text HTML. */
export function plain(value: string | null | undefined): string {
	if (!value) return '';
	return isRichText(value) ? richTextToPlainText(value) : value.trim();
}

/** YYYY-MM-DD from a PocketBase date ("2026-09-30 00:00:00.000Z"), or null when unset. */
export function dateOnly(value: string | null | undefined): string | null {
	return value ? value.slice(0, 10) : null;
}

/** An invoice's currency: its client's, falling back to USD like the invoice page. */
export function currencyOf(client: Client | null | undefined): string {
	return client?.currency || 'USD';
}

function daysBetween(from: string, to: string): number {
	return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Amounts for reporting. An invoice marked paid counts as fully settled even
 * when no payment was recorded (the edit form can set the status directly),
 * matching how the dashboard counts paid invoices.
 */
export function reportedAmounts(inv: InvoiceWithRelations) {
	const amounts = invoiceAmounts(inv, inv.expand?.invoice_items_via_invoice ?? []);
	return inv.status === 'paid' ? { ...amounts, paid: amounts.total, balance: 0 } : amounts;
}

function addTo(totals: Record<string, number>, currency: string, amount: number): void {
	totals[currency] = money((totals[currency] ?? 0) + amount);
}

export interface InvoiceSummary {
	id: string;
	number: string;
	subject: string;
	client: string;
	client_id: string;
	status: InvoiceStatus;
	/** True when overdue, including "sent" invoices past their due date. */
	past_due: boolean;
	issue_date: string | null;
	due_date: string | null;
	currency: string;
	total: number;
	paid: number;
	balance: number;
	url: string;
}

/** A compact invoice row. Needs `expand.client` and `expand.invoice_items_via_invoice`. */
export function summarizeInvoice(inv: InvoiceWithRelations, origin: string, today: string): InvoiceSummary {
	const client = inv.expand?.client;
	const { total, paid, balance } = reportedAmounts(inv);
	return {
		id: inv.id,
		number: inv.number,
		subject: inv.subject ?? '',
		client: client?.name ?? '',
		client_id: inv.client,
		status: inv.status,
		past_due: isPastDue(inv, today),
		issue_date: dateOnly(inv.issue_date),
		due_date: dateOnly(inv.due_date),
		currency: currencyOf(client),
		total,
		paid,
		balance,
		url: `${origin}/invoices/${inv.id}`
	};
}

// ── Scheduling ───────────────────────────────────────────────────────────────

/**
 * Payment terms and due date the way the invoice form derives them: a fixed
 * term sets the due date from the issue date, and an explicit due date that
 * the term doesn't produce makes the terms "custom". Without either, the
 * current values are kept (`currentTerms`, `currentDue`).
 */
export function schedule(
	issueDate: string,
	terms: PaymentTerms | undefined,
	dueDate: string | undefined,
	currentTerms: PaymentTerms | string,
	currentDue: string
): { payment_terms: string; due_date: string } {
	if (dueDate) {
		const matches = terms !== undefined && dueDateForTerms(issueDate, terms) === dueDate;
		return { payment_terms: matches ? terms : 'custom', due_date: dueDate };
	}
	const t = terms ?? currentTerms;
	const derived = dueDateForTerms(issueDate, t);
	if (derived) return { payment_terms: t, due_date: derived };
	if (!currentDue) throw new InvoiceOpError('Custom payment terms need a due_date (YYYY-MM-DD).');
	return { payment_terms: t, due_date: currentDue };
}

// ── Lookups ──────────────────────────────────────────────────────────────────

/**
 * Chooses the client a free-text reference means among name matches: the
 * exact name (case-insensitive), else the only match — preferring active
 * clients over archived ones. Ambiguity and no match are errors that list
 * what to try next.
 */
export function pickClientMatch(candidates: Client[], ref: string): Client {
	const wanted = ref.trim().toLowerCase();
	const prefer = (list: Client[]) => {
		if (list.length === 1) return list[0];
		const active = list.filter((c) => !c.archived);
		return active.length === 1 ? active[0] : null;
	};

	const exact = candidates.filter((c) => c.name.trim().toLowerCase() === wanted);
	const chosen = exact.length ? prefer(exact) : prefer(candidates);
	if (chosen) return chosen;

	if (candidates.length === 0) {
		throw new InvoiceOpError(`No client matches "${ref}". Use list_clients to search, or create_client to add one.`);
	}
	const options = (exact.length ? exact : candidates)
		.slice(0, 10)
		.map((c) => `${c.name} (id ${c.id}${c.archived ? ', archived' : ''})`)
		.join('; ');
	throw new InvoiceOpError(`Several clients match "${ref}": ${options}. Ask which one is meant and pass its id.`);
}

function isNotFound(e: unknown): boolean {
	return (e as { status?: number })?.status === 404;
}

/** The client for a name, partial name or id. Throws InvoiceOpError when none or several match. */
export async function resolveClient(pb: PocketBase, ref: string): Promise<Client> {
	const value = ref.trim();
	if (RECORD_ID.test(value)) {
		try {
			return await pb.collection('clients').getOne<Client>(value);
		} catch (e) {
			if (!isNotFound(e)) throw e;
		}
	}
	const { items } = await pb.collection('clients').getList<Client>(1, 50, {
		filter: pb.filter('name ~ {:q}', { q: value }),
		sort: 'name'
	});
	return pickClientMatch(items, value);
}

/** The invoice for a number or id, with its client expanded. Throws InvoiceOpError when missing. */
export async function resolveInvoice(
	pb: PocketBase,
	ref: string
): Promise<Invoice & { expand?: { client?: Client } }> {
	const value = ref.trim();
	if (RECORD_ID.test(value)) {
		try {
			return await pb.collection('invoices').getOne(value, { expand: 'client' });
		} catch (e) {
			if (!isNotFound(e)) throw e;
		}
	}
	try {
		return await pb
			.collection('invoices')
			.getFirstListItem(pb.filter('number = {:n}', { n: value }), { expand: 'client' });
	} catch (e) {
		if (!isNotFound(e)) throw e;
		throw new InvoiceOpError(`No invoice with number or id "${ref}". Use list_invoices to find it.`);
	}
}

// ── Invoices ─────────────────────────────────────────────────────────────────

export type InvoiceStatusFilter = InvoiceStatus | 'unpaid';

export interface ListInvoicesOptions {
	status?: InvoiceStatusFilter;
	client?: string;
	query?: string;
	issuedFrom?: string;
	issuedTo?: string;
	page?: number;
}

/** A page of invoices, newest first (overdue: oldest due date first). */
export async function listInvoices(pb: PocketBase, opts: ListInvoicesOptions, origin: string, today: string) {
	const filters: string[] = [];
	let sort = '-issue_date,-created';

	if (opts.status === 'overdue') {
		filters.push(
			pb.filter('(status = "overdue" || (status = "sent" && due_date != "" && due_date < {:today}))', {
				today: `${today} 00:00:00`
			})
		);
		sort = 'due_date';
	} else if (opts.status === 'unpaid') {
		filters.push('(status = "sent" || status = "overdue")');
	} else if (opts.status) {
		filters.push(pb.filter('status = {:status}', { status: opts.status }));
	}
	let clientName: string | null = null;
	if (opts.client) {
		const client = await resolveClient(pb, opts.client);
		clientName = client.name;
		filters.push(pb.filter('client = {:id}', { id: client.id }));
	}
	if (opts.query) {
		filters.push(pb.filter('(number ~ {:q} || subject ~ {:q} || client.name ~ {:q})', { q: opts.query }));
	}
	if (opts.issuedFrom) filters.push(pb.filter('issue_date >= {:d}', { d: `${opts.issuedFrom} 00:00:00` }));
	if (opts.issuedTo) filters.push(pb.filter('issue_date <= {:d}', { d: `${opts.issuedTo} 23:59:59` }));

	const page = Math.max(1, opts.page ?? 1);
	const result = await pb.collection('invoices').getList<InvoiceWithRelations>(page, MCP_PAGE_SIZE, {
		filter: filters.join(' && '),
		sort,
		expand: 'client,invoice_items_via_invoice'
	});

	return {
		...(clientName ? { client: clientName } : {}),
		page: result.page,
		total_pages: result.totalPages,
		total_invoices: result.totalItems,
		invoices: result.items.map((inv) => summarizeInvoice(inv, origin, today))
	};
}

/**
 * The email addresses on file for a client — its own and its contacts' —
 * lowercased. `send_invoice` only mails these, so a prompt-injected assistant
 * can't send invoices (or text slipped into the message) to an outside address.
 */
export async function emailsOnFile(pb: PocketBase, clientId: string): Promise<Set<string>> {
	const [client, contacts] = await Promise.all([
		pb.collection('clients').getOne<Client>(clientId, { fields: 'email' }),
		pb.collection('contacts').getFullList<Contact>({
			filter: pb.filter('client = {:id}', { id: clientId }),
			fields: 'email'
		})
	]);
	const emails = [client.email, ...contacts.map((c) => c.email)];
	return new Set(emails.filter(Boolean).map((e) => e.trim().toLowerCase()));
}

/** Everything about one invoice: amounts, line items, contacts to email, recent activity. */
export async function getInvoiceDetail(pb: PocketBase, ref: string, origin: string, today: string) {
	const invoice = await resolveInvoice(pb, ref);
	const client = invoice.expand?.client ?? null;
	const [items, logs, contacts] = await Promise.all([
		pb.collection('invoice_items').getFullList<InvoiceItem>({
			filter: pb.filter('invoice = {:id}', { id: invoice.id }),
			sort: 'created'
		}),
		pb.collection('invoice_logs').getList<InvoiceLog>(1, 20, {
			filter: pb.filter('invoice = {:id}', { id: invoice.id }),
			sort: '-occurred_at,-created'
		}),
		client
			? pb.collection('contacts').getFullList<Contact>({
					filter: pb.filter('client = {:id}', { id: client.id }),
					sort: 'first_name,last_name'
				})
			: Promise.resolve([] as Contact[])
	]);

	const summary = summarizeInvoice(
		{ ...invoice, expand: { client: client ?? undefined, invoice_items_via_invoice: items } },
		origin,
		today
	);
	const amounts = invoiceAmounts(invoice, items); // subtotal and tax don't depend on status

	return {
		...summary,
		client: client ? { id: client.id, name: client.name, email: client.email || null } : null,
		payment_terms: invoice.payment_terms || null,
		tax_percent: invoice.tax_percent ?? 0,
		subtotal: amounts.subtotal,
		tax: amounts.tax,
		items: items.map((i) => ({
			description: plain(i.description),
			quantity: i.quantity,
			unit_price: i.unit_price,
			amount: money(i.quantity * i.unit_price)
		})),
		notes: plain(invoice.notes),
		contacts: contacts
			.filter((c) => c.email)
			.map((c) => ({ name: `${c.first_name} ${c.last_name}`.trim(), email: c.email, title: c.title || null })),
		recent_activity: logs.items.map((l) => ({
			date: dateOnly(l.occurred_at || l.created),
			action: l.action,
			detail: l.detail
		})),
		pdf_url: `${origin}/api/invoice/${invoice.id}/pdf`
	};
}

// ── Clients ──────────────────────────────────────────────────────────────────

function clientRow(c: Client, origin: string) {
	return {
		id: c.id,
		name: c.name,
		email: c.email || null,
		currency: c.currency || null,
		default_hourly_rate: c.default_hourly_rate || null,
		archived: !!c.archived,
		url: `${origin}/clients/${c.id}`
	};
}

/** A page of clients by name, optionally including archived ones. */
export async function listClients(
	pb: PocketBase,
	opts: { query?: string; includeArchived?: boolean; page?: number },
	origin: string
) {
	const filters: string[] = [];
	if (!opts.includeArchived) filters.push('archived != true');
	if (opts.query) filters.push(pb.filter('(name ~ {:q} || email ~ {:q})', { q: opts.query }));
	const result = await pb.collection('clients').getList<Client>(Math.max(1, opts.page ?? 1), MCP_PAGE_SIZE, {
		filter: filters.join(' && '),
		sort: 'name'
	});
	return {
		page: result.page,
		total_pages: result.totalPages,
		total_clients: result.totalItems,
		clients: result.items.map((c) => clientRow(c, origin))
	};
}

/** Totals for one client's invoices (all in the client's currency). */
export function clientTotals(invoices: InvoiceWithRelations[], today: string) {
	const totals = { outstanding_balance: 0, overdue_balance: 0, paid_total: 0, draft_total: 0, invoice_count: invoices.length };
	for (const inv of invoices) {
		const { total, paid, balance } = reportedAmounts(inv);
		if (inv.status === 'sent' || inv.status === 'overdue') totals.outstanding_balance += balance;
		if (isPastDue(inv, today)) totals.overdue_balance += balance;
		if (inv.status === 'draft') totals.draft_total += total;
		if (inv.status !== 'draft' && inv.status !== 'written_off') totals.paid_total += paid;
	}
	return {
		...totals,
		outstanding_balance: money(totals.outstanding_balance),
		overdue_balance: money(totals.overdue_balance),
		paid_total: money(totals.paid_total),
		draft_total: money(totals.draft_total)
	};
}

/** One client with contacts, balances and their most recent invoices. */
export async function getClientDetail(pb: PocketBase, ref: string, origin: string, today: string) {
	const client = await resolveClient(pb, ref);
	const [contacts, invoices] = await Promise.all([
		pb.collection('contacts').getFullList<Contact>({
			filter: pb.filter('client = {:id}', { id: client.id }),
			sort: 'first_name,last_name'
		}),
		pb.collection('invoices').getFullList<InvoiceWithRelations>({
			filter: pb.filter('client = {:id}', { id: client.id }),
			sort: '-issue_date,-created',
			expand: 'invoice_items_via_invoice'
		})
	]);
	const withClient = invoices.map((inv) => ({ ...inv, expand: { ...inv.expand, client } }));

	return {
		...clientRow(client, origin),
		currency: currencyOf(client),
		address: plain(client.address) || null,
		contacts: contacts.map((c) => ({
			name: `${c.first_name} ${c.last_name}`.trim(),
			email: c.email || null,
			title: c.title || null,
			phone: c.phone || null
		})),
		totals: clientTotals(withClient, today),
		recent_invoices: withClient.slice(0, 5).map((inv) => summarizeInvoice(inv, origin, today))
	};
}

// ── Overview ─────────────────────────────────────────────────────────────────

/**
 * Business snapshot from invoices (with client + items expanded), grouped by
 * currency since clients can be billed in different ones. "Paid this year"
 * follows the dashboard: paid invoices issued since January 1.
 */
export function buildOverview(invoices: InvoiceWithRelations[], origin: string, today: string) {
	const yearStart = `${today.slice(0, 4)}-01-01`;
	const outstanding = { invoice_count: 0, balance_by_currency: {} as Record<string, number> };
	const overdue = { invoice_count: 0, balance_by_currency: {} as Record<string, number> };
	const drafts = { invoice_count: 0, total_by_currency: {} as Record<string, number> };
	const paidThisYear = { invoice_count: 0, total_by_currency: {} as Record<string, number> };
	const overdueRows: (InvoiceSummary & { days_overdue: number })[] = [];

	for (const inv of invoices) {
		const s = summarizeInvoice(inv, origin, today);
		if (inv.status === 'sent' || inv.status === 'overdue') {
			outstanding.invoice_count++;
			addTo(outstanding.balance_by_currency, s.currency, s.balance);
		}
		if (s.past_due) {
			overdue.invoice_count++;
			addTo(overdue.balance_by_currency, s.currency, s.balance);
			overdueRows.push({ ...s, days_overdue: s.due_date ? daysBetween(s.due_date, today) : 0 });
		}
		if (inv.status === 'draft') {
			drafts.invoice_count++;
			addTo(drafts.total_by_currency, s.currency, s.total);
		}
		if (inv.status === 'paid' && (s.issue_date ?? '') >= yearStart) {
			paidThisYear.invoice_count++;
			addTo(paidThisYear.total_by_currency, s.currency, s.total);
		}
	}

	overdueRows.sort((a, b) => b.days_overdue - a.days_overdue);
	return {
		today,
		outstanding,
		overdue: {
			...overdue,
			invoices: overdueRows.slice(0, OVERVIEW_LIST_LIMIT),
			...(overdueRows.length > OVERVIEW_LIST_LIMIT
				? { more: `${overdueRows.length - OVERVIEW_LIST_LIMIT} more — use list_invoices with status "overdue".` }
				: {})
		},
		drafts,
		paid_this_year: paidThisYear
	};
}

export async function getOverview(pb: PocketBase, origin: string, today: string) {
	// Everything not yet paid, plus this year's paid invoices for the year total.
	const invoices = await pb.collection('invoices').getFullList<InvoiceWithRelations>({
		filter: pb.filter('status != "paid" || issue_date >= {:start}', { start: `${today.slice(0, 4)}-01-01 00:00:00` }),
		expand: 'client,invoice_items_via_invoice'
	});
	return buildOverview(invoices, origin, today);
}
