/**
 * The MCP server behind /mcp: the tools an AI assistant uses to work with
 * Yield. A fresh server is built per request for the token's scopes — write
 * tools are only registered when the connection was approved with changes
 * allowed, so a read-only connection never sees them.
 */
import type PocketBase from 'pocketbase';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { Client, InvoiceItem, PaymentTerms } from '$lib/types.js';
import { getPb as defaultGetPb } from '$lib/pb.server.js';
import { getSmtpSettings } from '$lib/mail.server.js';
import { suggestNextNumber } from '$lib/numbering.server.js';
import { pbErrorMessage } from '$lib/pocketbase.js';
import { describeChanges, type LineItemValues } from '$lib/changes.js';
import { pushServerError } from '$lib/server-error-log.server.js';
import { SCOPE_WRITE } from '$lib/oauth.server.js';
import {
	InvoiceOpError,
	createInvoice,
	deleteDraftInvoice,
	emailInvoice,
	invoiceAmounts,
	recordPayment,
	setInvoiceStatus,
	todayIso,
	updateInvoice
} from '$lib/invoices.server.js';
import {
	emailsOnFile,
	currencyOf,
	dateOnly,
	getClientDetail,
	getInvoiceDetail,
	getOverview,
	listClients,
	listInvoices,
	resolveClient,
	resolveInvoice,
	schedule
} from '$lib/mcp-data.server.js';

// ── Shared input schemas ─────────────────────────────────────────────────────

const isoDate = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
	.refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Not a real date');

const invoiceRef = z.string().trim().min(1).describe('Invoice number (e.g. "INV-42") or id');
const clientRef = z.string().trim().min(1).describe('Client name (or part of it) or id');
const paymentTerms = z
	.enum(['upon_receipt', 'net_15', 'net_30', 'net_45', 'net_60', 'custom'])
	.describe('Payment terms. A fixed term sets the due date from the issue date; use "custom" with due_date.');
const lineItems = z
	.array(
		z.object({
			description: z.string().trim().min(1).max(5000).describe('What was delivered, e.g. "Website design — 12 hours"'),
			quantity: z.number().finite().default(1).describe('Hours or units (default 1)'),
			unit_price: z
				.number()
				.finite()
				.optional()
				.describe("Price per unit, before tax. Omit to use the client's default hourly rate.")
		})
	)
	.min(1)
	.max(100);

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

const INSTRUCTIONS = `Yield is a self-hosted invoicing app for a freelancer or small agency. These tools read and manage its clients, invoices and payments.

- Money is in each client's currency (see the currency field); totals include tax and are rounded to cents.
- Clients and invoices can be named the way a person would ("Acme", "INV-42") or by id. If a name matches several clients the tool says so — ask the user which one they mean.
- New invoices are created as drafts. Nothing reaches a client unless send_invoice is called, which emails the invoice PDF: confirm the recipients and the invoice with the user first.
- Every record has a url; link the user to it when you mention an invoice or client.`;

const READ_ONLY_NOTE = `

This connection is read-only, so it can't create or change anything. To allow changes, disconnect it in Yield (System Settings → AI assistants) and connect again with "Allow changes" checked.`;

// ── Result helpers ───────────────────────────────────────────────────────────

function ok(data: unknown): CallToolResult {
	return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function toolError(message: string): CallToolResult {
	return { isError: true, content: [{ type: 'text', text: message }] };
}

/**
 * Runs a tool body, turning failures into tool errors the assistant can act
 * on: Yield's own messages and PocketBase validation errors pass through;
 * anything else is logged for the debug page and reported generically.
 */
async function run(tool: string, body: () => Promise<unknown>): Promise<CallToolResult> {
	try {
		return ok(await body());
	} catch (e) {
		if (e instanceof InvoiceOpError) return toolError(e.message);
		const status = (e as { status?: number })?.status;
		if (status === 400) return toolError(pbErrorMessage(e, 'Yield rejected those values.'));
		if (status === 404) return toolError('That record no longer exists in Yield.');
		const err = e as Error;
		pushServerError(`MCP tool ${tool} failed: ${err?.message ?? String(e)}`, err?.stack, '/mcp');
		return toolError('Yield hit an unexpected error. Details are on its debug page (System Settings → Debug).');
	}
}

/** Line items with any missing price filled from the default hourly rate. */
function priceItems(
	items: { description: string; quantity: number; unit_price?: number }[],
	defaultRate: number,
	clientName: string
): LineItemValues[] {
	return items.map((item, i) => {
		if (item.unit_price === undefined && !defaultRate) {
			throw new InvoiceOpError(
				`Line item ${i + 1} has no unit_price, and neither ${clientName} nor the business settings have a default hourly rate.`
			);
		}
		return { description: item.description, quantity: item.quantity, unit_price: item.unit_price ?? defaultRate };
	});
}

function defaultRate(client: Client, settingsRate: number | undefined): number {
	return client.default_hourly_rate || settingsRate || 0;
}

// ── Server ───────────────────────────────────────────────────────────────────

export interface YieldMcpOptions {
	/** Public origin of the app, for record URLs. */
	origin: string;
	/** Scopes granted to the calling token. */
	scopes: string[];
	/** PocketBase client factory (tests pass a fake). */
	getPb?: () => Promise<PocketBase>;
}

export function createYieldMcpServer({ origin, scopes, getPb = defaultGetPb }: YieldMcpOptions): McpServer {
	const canWrite = scopes.includes(SCOPE_WRITE);
	const server = new McpServer(
		{ name: 'yield', title: 'Yield', version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev' },
		{ instructions: INSTRUCTIONS + (canWrite ? '' : READ_ONLY_NOTE) }
	);

	const db = async () => {
		const pb = await getPb();
		pb.autoCancellation(false);
		return pb;
	};

	// ── Read tools ───────────────────────────────────────────────────────────

	server.registerTool(
		'get_overview',
		{
			title: 'Business overview',
			description:
				"Snapshot of the business: what's outstanding, what's overdue (with the overdue invoices listed, most overdue first), draft invoices, and invoices paid this year — totals grouped by currency. Start here for questions like \"what's overdue?\" or \"how much am I owed?\".",
			annotations: READ_ONLY
		},
		async () => run('get_overview', async () => getOverview(await db(), origin, todayIso()))
	);

	server.registerTool(
		'list_invoices',
		{
			title: 'List invoices',
			description:
				'Search invoices, 20 per page. Filter by status ("overdue" includes sent invoices past their due date; "unpaid" means sent or overdue), client, text in the number/subject/client name, and issue date range.',
			inputSchema: z.object({
				status: z.enum(['draft', 'sent', 'paid', 'overdue', 'written_off', 'unpaid']).optional(),
				client: clientRef.optional(),
				query: z.string().trim().min(1).max(200).optional().describe('Text to find in the invoice number, subject or client name'),
				issued_from: isoDate.optional().describe('Earliest issue date, YYYY-MM-DD'),
				issued_to: isoDate.optional().describe('Latest issue date, YYYY-MM-DD'),
				page: z.number().int().min(1).optional()
			}),
			annotations: READ_ONLY
		},
		async (args) =>
			run('list_invoices', async () =>
				listInvoices(
					await db(),
					{
						status: args.status,
						client: args.client,
						query: args.query,
						issuedFrom: args.issued_from,
						issuedTo: args.issued_to,
						page: args.page
					},
					origin,
					todayIso()
				)
			)
	);

	server.registerTool(
		'get_invoice',
		{
			title: 'Get invoice',
			description:
				"One invoice in full: line items, tax, total, amount paid and balance, status, the client's contacts with email addresses, recent activity, and links to the invoice and its PDF.",
			inputSchema: z.object({ invoice: invoiceRef }),
			annotations: READ_ONLY
		},
		async ({ invoice }) => run('get_invoice', async () => getInvoiceDetail(await db(), invoice, origin, todayIso()))
	);

	server.registerTool(
		'list_clients',
		{
			title: 'List clients',
			description: 'Search clients by name or email, 20 per page. Archived clients are left out unless include_archived is true.',
			inputSchema: z.object({
				query: z.string().trim().min(1).max(200).optional(),
				include_archived: z.boolean().optional(),
				page: z.number().int().min(1).optional()
			}),
			annotations: READ_ONLY
		},
		async (args) =>
			run('list_clients', async () =>
				listClients(await db(), { query: args.query, includeArchived: args.include_archived, page: args.page }, origin)
			)
	);

	server.registerTool(
		'get_client',
		{
			title: 'Get client',
			description:
				"One client: contact details and contacts, currency and default hourly rate, what they owe (outstanding and overdue balances), what they've paid, and their 5 most recent invoices.",
			inputSchema: z.object({ client: clientRef }),
			annotations: READ_ONLY
		},
		async ({ client }) => run('get_client', async () => getClientDetail(await db(), client, origin, todayIso()))
	);

	if (!canWrite) return server;

	// ── Write tools ──────────────────────────────────────────────────────────

	server.registerTool(
		'create_client',
		{
			title: 'Create client',
			description: 'Add a new client. Refuses a name that already exists.',
			inputSchema: z.object({
				name: z.string().trim().min(1).max(200),
				email: z.email().optional().describe('Billing email address'),
				address: z.string().max(2000).optional().describe('Postal address; use line breaks between lines'),
				currency: z
					.string()
					.regex(/^[A-Za-z]{3}$/, 'Use a 3-letter ISO currency code')
					.optional()
					.describe("ISO currency code, e.g. CAD or USD. Defaults to the business's default currency."),
				default_hourly_rate: z.number().nonnegative().optional()
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
		},
		async (args) =>
			run('create_client', async () => {
				const pb = await db();
				const { items } = await pb.collection('clients').getList<Client>(1, 50, {
					filter: pb.filter('name ~ {:q}', { q: args.name })
				});
				const clash = items.find((c) => c.name.trim().toLowerCase() === args.name.toLowerCase());
				if (clash) {
					throw new InvoiceOpError(`A client named "${clash.name}" already exists (id ${clash.id}${clash.archived ? ', archived' : ''}).`);
				}
				const settings = await getSmtpSettings(pb).catch(() => null);
				const created = await pb.collection('clients').create<Client>({
					name: args.name,
					email: args.email ?? '',
					address: args.address ?? '',
					currency: (args.currency ?? settings?.default_currency ?? 'CAD').toUpperCase(),
					harvest_id: '',
					default_hourly_rate: args.default_hourly_rate ?? 0,
					archived: false
				});
				return { created: true, ...(await getClientDetail(pb, created.id, origin, todayIso())) };
			})
	);

	server.registerTool(
		'create_invoice',
		{
			title: 'Create invoice',
			description:
				"Create a draft invoice for a client. Issue date defaults to today, payment terms to net 30, and tax rate and notes to the business defaults. Items without a unit_price use the client's default hourly rate. The invoice is not sent — use send_invoice for that.",
			inputSchema: z.object({
				client: clientRef,
				items: lineItems,
				subject: z.string().trim().min(1).max(200).describe('Required one-line description, e.g. "Website redesign — March"'),
				issue_date: isoDate.optional(),
				payment_terms: paymentTerms.optional(),
				due_date: isoDate.optional().describe('Explicit due date; overrides payment_terms'),
				tax_percent: z.number().min(0).max(100).optional().describe('Sales tax rate in percent, e.g. 13'),
				notes: z.string().max(5000).optional().describe('Notes printed on the invoice'),
				number: z.string().trim().min(1).max(50).optional().describe('Invoice number; omit to use the next number in sequence')
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
		},
		async (args) =>
			run('create_invoice', async () => {
				const pb = await db();
				const client = await resolveClient(pb, args.client);
				if (client.archived) {
					throw new InvoiceOpError(`${client.name} is archived. Restore the client in Yield before invoicing them.`);
				}
				const settings = await getSmtpSettings(pb).catch(() => null);
				const issueDate = args.issue_date ?? todayIso();
				const { payment_terms, due_date } = schedule(issueDate, args.payment_terms, args.due_date, 'net_30', '');
				const items = priceItems(args.items, defaultRate(client, settings?.default_hourly_rate), client.name);

				const created = await createInvoice(
					pb,
					{
						client: client.id,
						subject: args.subject,
						issue_date: issueDate,
						due_date,
						payment_terms,
						status: 'draft',
						tax_percent: args.tax_percent ?? settings?.default_tax_percent ?? 5,
						notes: args.notes ?? settings?.invoice_default_notes ?? ''
					},
					items,
					args.number ?? (await suggestNextNumber(pb, 'invoice', settings)),
					{ autoNumber: !args.number, settings }
				);
				return { created: true, ...(await getInvoiceDetail(pb, created.id, origin, todayIso())) };
			})
	);

	server.registerTool(
		'update_invoice',
		{
			title: 'Update invoice',
			description:
				'Change an invoice. Only the fields you pass change; passing items replaces all line items. Changing the issue date or payment terms recalculates the due date, as in the invoice form. Use set_invoice_status for status and record_payment for payments.',
			inputSchema: z.object({
				invoice: invoiceRef,
				client: clientRef.optional().describe('Move the invoice to another client'),
				number: z.string().trim().min(1).max(50).optional(),
				subject: z.string().trim().min(1).max(200).optional().describe('Required on every invoice, so it can be changed but not cleared'),
				issue_date: isoDate.optional(),
				payment_terms: paymentTerms.optional(),
				due_date: isoDate.optional(),
				tax_percent: z.number().min(0).max(100).optional(),
				notes: z.string().max(5000).optional(),
				items: lineItems.optional().describe('The complete new list of line items')
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
		},
		async (args) =>
			run('update_invoice', async () => {
				const pb = await db();
				const invoice = await resolveInvoice(pb, args.invoice);
				const client = args.client ? await resolveClient(pb, args.client) : invoice.expand?.client;

				const fields: Parameters<typeof updateInvoice>[2] = {};
				if (args.client && client) fields.client = client.id;
				if (args.number !== undefined) fields.number = args.number;
				if (args.subject !== undefined) fields.subject = args.subject;
				if (args.tax_percent !== undefined) fields.tax_percent = args.tax_percent;
				if (args.notes !== undefined) fields.notes = args.notes;
				if (args.issue_date !== undefined || args.payment_terms !== undefined || args.due_date !== undefined) {
					const issueDate = args.issue_date ?? dateOnly(invoice.issue_date) ?? todayIso();
					const next = schedule(
						issueDate,
						args.payment_terms,
						args.due_date,
						invoice.payment_terms as PaymentTerms,
						dateOnly(invoice.due_date) ?? ''
					);
					if (args.issue_date !== undefined) fields.issue_date = issueDate;
					fields.payment_terms = next.payment_terms;
					fields.due_date = next.due_date;
				}

				let items: LineItemValues[] | undefined;
				if (args.items) {
					const settings = await getSmtpSettings(pb).catch(() => null);
					const rate = client ? defaultRate(client, settings?.default_hourly_rate) : settings?.default_hourly_rate || 0;
					items = priceItems(args.items, rate, client?.name ?? 'the client');
				}
				if (Object.keys(fields).length === 0 && !items) {
					throw new InvoiceOpError('Nothing to change — pass at least one field to update.');
				}

				const changes = await updateInvoice(pb, invoice.id, fields, items);
				return {
					changes: changes.length ? describeChanges(changes) : 'Nothing changed — the invoice already had those values.',
					invoice: await getInvoiceDetail(pb, invoice.id, origin, todayIso())
				};
			})
	);

	server.registerTool(
		'set_invoice_status',
		{
			title: 'Set invoice status',
			description:
				'Mark an invoice as draft, sent (e.g. when the user delivered it outside Yield) or written_off (uncollectible). Paid is set by record_payment, and overdue is applied automatically after the due date.',
			inputSchema: z.object({ invoice: invoiceRef, status: z.enum(['draft', 'sent', 'written_off']) }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
		},
		async ({ invoice, status }) =>
			run('set_invoice_status', async () => {
				const pb = await db();
				const inv = await resolveInvoice(pb, invoice);
				const { from, to } = await setInvoiceStatus(pb, inv.id, status);
				return { invoice: inv.number, previous_status: from, status: to, url: `${origin}/invoices/${inv.id}` };
			})
	);

	server.registerTool(
		'record_payment',
		{
			title: 'Record payment',
			description:
				'Record a payment received for an invoice. Omit amount to record the full remaining balance. The invoice is marked paid once fully covered. Calling this twice records two payments.',
			inputSchema: z.object({
				invoice: invoiceRef,
				amount: z.number().positive().optional().describe("Amount received, in the invoice's currency"),
				note: z.string().trim().max(500).optional().describe('e.g. "E-transfer" or "Cheque #1042"')
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
		},
		async ({ invoice, amount, note }) =>
			run('record_payment', async () => {
				const pb = await db();
				const inv = await resolveInvoice(pb, invoice);
				if (inv.status === 'paid') throw new InvoiceOpError(`Invoice ${inv.number} is already marked paid.`);
				let value = amount;
				if (value === undefined) {
					const items = await pb.collection('invoice_items').getFullList<Pick<InvoiceItem, 'quantity' | 'unit_price'>>({
						filter: pb.filter('invoice = {:id}', { id: inv.id }),
						fields: 'quantity,unit_price'
					});
					value = invoiceAmounts(inv, items).balance;
					if (value <= 0) throw new InvoiceOpError(`Invoice ${inv.number} has no balance left to pay.`);
				}
				const result = await recordPayment(pb, inv.id, value, note ?? '');
				return {
					invoice: inv.number,
					recorded: value,
					currency: currencyOf(inv.expand?.client),
					total: result.total,
					paid: result.paid,
					balance: result.balance,
					status: result.status,
					url: `${origin}/invoices/${inv.id}`
				};
			})
	);

	server.registerTool(
		'send_invoice',
		{
			title: 'Email invoice',
			description:
				"Email the invoice PDF using Yield's SMTP settings, log it, and move a draft to sent. Recipients must be on file for the invoice's client (its email or a contact's, as get_invoice lists them); to use another address, the user adds it as a contact in Yield first. Confirm the recipients and the invoice with the user before calling.",
			inputSchema: z.object({
				invoice: invoiceRef,
				to: z.array(z.email()).min(1).max(10).describe("Recipient email addresses, from the client's email or contacts"),
				message: z.string().max(5000).optional().describe('Optional personal message for the email body')
			}),
			// Not destructive in the data sense, but an email can't be taken back:
			// flagging it makes clients ask before each send.
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
		},
		async ({ invoice, to, message }) =>
			run('send_invoice', async () => {
				const pb = await db();
				const smtp = await getSmtpSettings(pb);
				if (!smtp?.smtp_host || !smtp.smtp_from_email) {
					throw new InvoiceOpError("Email isn't set up in Yield yet (System Settings → SMTP), so the invoice can't be sent.");
				}
				const inv = await resolveInvoice(pb, invoice);
				const recipients = [...new Set(to.map((e) => e.trim().toLowerCase()))];
				const clientName = inv.expand?.client?.name ?? 'this client';
				const onFile = await emailsOnFile(pb, inv.client);
				const unknown = recipients.filter((r) => !onFile.has(r));
				if (unknown.length) {
					throw new InvoiceOpError(
						`${unknown.join(', ')} ${unknown.length === 1 ? "isn't" : "aren't"} on file for ${clientName}. ` +
							"Over an AI connection Yield only emails the client's own address and its contacts' addresses. " +
							'Ask the user to add the address in Yield (as a contact of the client) first.'
					);
				}
				let markedSent: boolean;
				try {
					({ markedSent } = await emailInvoice(pb, inv.id, recipients, inv.expand?.client?.name ?? '', message));
				} catch (e) {
					if (e instanceof InvoiceOpError) throw e;
					throw new InvoiceOpError(`Sending failed: ${(e as Error).message}`);
				}
				return {
					invoice: inv.number,
					sent_to: recipients,
					status: markedSent ? 'sent' : inv.status,
					url: `${origin}/invoices/${inv.id}`
				};
			})
	);

	server.registerTool(
		'delete_invoice',
		{
			title: 'Delete draft invoice',
			description: "Permanently delete a draft invoice that was never sent. Invoices that have been sent, paid or given another status (even if set back to draft) can't be deleted with this tool.",
			inputSchema: z.object({ invoice: invoiceRef }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
		},
		async ({ invoice }) =>
			run('delete_invoice', async () => {
				const pb = await db();
				const inv = await resolveInvoice(pb, invoice);
				await deleteDraftInvoice(pb, inv.id);
				return { deleted: true, invoice: inv.number };
			})
	);

	return server;
}
