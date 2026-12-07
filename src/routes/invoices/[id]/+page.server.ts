import { error, fail, redirect } from '@sveltejs/kit';
import type { Invoice, InvoiceItem, Client, InvoiceLog, Contact, InvoiceStatus } from '#lib/types.js';
import { getSmtpSettings, DEFAULT_EMAIL_SUBJECT, DEFAULT_EMAIL_BODY, interpolateEmailTemplate, subjectVars } from '#lib/mail.server.js';
import { resolveRecipients } from '#lib/recipients.js';
import { InvoiceOpError, emailInvoice, recordPayment, setInvoiceStatus } from '#lib/invoices.server.js';
import { getPb } from '#lib/pb.server.js';

export async function load({ params }) {
	const pb = await getPb();

	try {
		const [invoice, items, logs, smtp] = await Promise.all([
			pb.collection('invoices').getOne<Invoice & { expand: { client: Client } }>(params.id, { expand: 'client' }),
			pb.collection('invoice_items').getFullList<InvoiceItem>({
				filter: pb.filter('invoice = {:id}', { id: params.id }),
				sort: 'created'
			}),
			pb.collection('invoice_logs').getFullList<InvoiceLog>({
				filter: pb.filter('invoice = {:id}', { id: params.id }),
				sort: 'occurred_at,created'
			}),
			getSmtpSettings(pb)
		]);

		const client = invoice.expand?.client ?? null;
		const currency = client?.currency || 'USD';

		// Load contacts for the invoice's client
		const contacts = client
			? await pb.collection('contacts').getFullList<Contact>({
					filter: pb.filter('client = {:client}', { client: client.id }),
					sort: 'first_name,last_name'
				}).catch(() => [] as Contact[])
			: [] as Contact[];

		const subtotal = items.reduce((s: number, i: InvoiceItem) => s + i.quantity * i.unit_price, 0);
		const total = subtotal * (1 + invoice.tax_percent / 100);
		const fmtCurrency = (n: number) =>
			new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(n);
		const fmtDate = (d: string) =>
			d ? new Date(d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : '—';

		const vars: Record<string, string> = {
			invoice_number: invoice.number,
			...subjectVars(invoice.subject),
			client_name: client?.name ?? '',
			total: fmtCurrency(total),
			due_date: fmtDate(invoice.due_date),
			issue_date: fmtDate(invoice.issue_date),
			company_name: smtp?.company_name || smtp?.smtp_from_name || '',
			due_date_line: invoice.due_date ? `Due date: ${fmtDate(invoice.due_date)}\n\n` : ''
		};

		const emailSubject = interpolateEmailTemplate(
			smtp?.email_subject?.trim() || DEFAULT_EMAIL_SUBJECT, vars
		);
		const emailBody = interpolateEmailTemplate(
			smtp?.email_body?.trim() || DEFAULT_EMAIL_BODY, vars
		);

		return { invoice, items, logs, contacts, emailSubject, emailBody, smtpConfigured: !!(smtp?.smtp_host && smtp?.smtp_from_email) };
	} catch {
		throw error(404, 'Invoice not found');
	}
}

export const actions = {
	updateStatus: async ({ request, params }) => {
		const pb = await getPb();
		const data = await request.formData();
		const status = data.get('status')?.toString();

		if (!['draft', 'written_off'].includes(status ?? '')) {
			return fail(400, { error: 'Invalid status' });
		}

		try {
			await setInvoiceStatus(pb, params.id, status as InvoiceStatus);
		} catch {
			return fail(500, { error: 'Failed to update status' });
		}

		return { success: true };
	},

	addNote: async ({ request, params }) => {
		const pb = await getPb();
		const data = await request.formData();
		const note = data.get('note')?.toString().trim();
		if (!note) return fail(400, { error: 'Note cannot be empty' });
		try {
			await pb.collection('invoice_logs').create({
				invoice: params.id,
				action: 'note',
				detail: note,
				occurred_at: new Date().toISOString()
			});
		} catch {
			return fail(500, { error: 'Failed to add note' });
		}
		return { success: true };
	},

	recordPayment: async ({ request, params }) => {
		const pb = await getPb();
		const data = await request.formData();
		const amount = parseFloat(data.get('amount')?.toString() || '0');
		const note = data.get('note')?.toString().trim() || '';

		try {
			await recordPayment(pb, params.id, amount, note);
		} catch (e) {
			// Invalid amounts and overpayments come back as InvoiceOpError
			if (e instanceof InvoiceOpError) return fail(400, { error: e.message });
			return fail(500, { error: 'Failed to record payment' });
		}
		return { success: true };
	},

	delete: async ({ params }) => {
		const pb = await getPb();
		try {
			await pb.collection('invoices').delete(params.id);
		} catch {
			return fail(500, { error: 'Failed to delete invoice' });
		}
		return redirect(302, '/invoices');
	},

	sendInvoice: async ({ request, params }) => {
		const pb = await getPb();
		const fd = await request.formData();
		const message = fd.get('message')?.toString().trim() || undefined;
		const extraRecipientsRaw = fd.get('extra_recipients')?.toString().trim() || '';
		const contactIdsRaw = fd.getAll('contact_ids').map((v) => v.toString()).filter(Boolean);

		const includeClientEmail = fd.get('include_client_email') === 'on';

		let clientEmail = '';
		let clientId = '';
		let toName = '';
		try {
			const inv = await pb
				.collection('invoices')
				.getOne<Invoice & { expand: { client: Client } }>(params.id, { expand: 'client' });
			clientEmail = inv.expand?.client?.email ?? '';
			clientId = inv.expand?.client?.id ?? '';
			toName = inv.expand?.client?.name ?? '';
		} catch {
			return fail(404, { sendError: 'Invoice not found.' });
		}

		// Resolve emails from selected contact IDs
		const contactEmails: string[] = [];
		if (contactIdsRaw.length > 0 && clientId) {
			try {
				const contacts = await pb.collection('contacts').getFullList<Contact>({
					filter: pb.filter('client = {:client}', { client: clientId }),
					fields: 'id,email'
				});
				const contactMap = new Map(contacts.map((c) => [c.id, c.email]));
				for (const id of contactIdsRaw) {
					const email = contactMap.get(id);
					if (email) contactEmails.push(email);
				}
			} catch {
				return fail(500, { sendError: 'Could not load contacts. Nothing was sent.' });
			}
		}

		// Send only to what was explicitly selected — never fall back to client.email
		const allEmails = resolveRecipients({ contactEmails, clientEmail, includeClientEmail, extraRaw: extraRecipientsRaw });

		if (allEmails.length === 0) {
			return fail(400, { sendError: 'No recipients specified. Add a contact with an email address or enter additional recipients below.' });
		}

		try {
			// Sends, logs the send and auto-advances draft → sent
			await emailInvoice(pb, params.id, allEmails, toName, message);
		} catch (e) {
			return fail(e instanceof InvoiceOpError ? 400 : 500, { sendError: (e as Error).message });
		}

		return { sendSuccess: true };
	},

	logEmail: async ({ params }) => {
		const pb = await getPb();
		try {
			await pb.collection('invoice_logs').create({
				invoice: params.id,
				action: 'email_sent',
				detail: 'Email marked as sent manually',
				occurred_at: new Date().toISOString()
			});
		} catch {
			return fail(500, { error: 'Failed to log email' });
		}
		return { logEmailSuccess: true };
	}
};
