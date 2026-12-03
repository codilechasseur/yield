import { error, fail, redirect } from '@sveltejs/kit';
import type { Invoice, InvoiceItem, Client } from '$lib/types.js';
import { pbErrorMessage } from '$lib/pocketbase.js';
import { getPb } from '$lib/pb.server.js';
import { updateInvoice } from '$lib/invoices.server.js';

export async function load({ params }) {
	const pb = await getPb();
	try {
		const [invoice, items, clients] = await Promise.all([
			pb.collection('invoices').getOne<Invoice & { expand: { client: Client } }>(params.id, { expand: 'client' }),
			pb.collection('invoice_items').getFullList<InvoiceItem>({ filter: pb.filter('invoice = {:id}', { id: params.id }), sort: 'created' }),
			pb.collection('clients').getFullList<Client>({ sort: 'name', filter: 'archived = false' })
		]);
		return { invoice, items, clients };
	} catch {
		throw error(404, 'Invoice not found');
	}
}

export const actions = {
	default: async ({ request, params }) => {
		const pb = await getPb();
		const data = await request.formData();

		const client = data.get('client')?.toString();
		const number = data.get('number')?.toString().trim();
		const subject = data.get('subject')?.toString().trim() ?? '';
		const issue_date = data.get('issue_date')?.toString();
		const due_date = data.get('due_date')?.toString();
		const payment_terms = data.get('payment_terms')?.toString() || 'net_30';
		const status = data.get('status')?.toString() || 'draft';
		const tax_percent = parseFloat(data.get('tax_percent')?.toString() || '0');
		const notes = data.get('notes')?.toString() || '';

		if (!client) return fail(400, { error: 'Client is required' });
		if (!number) return fail(400, { error: 'Invoice number is required' });
		if (!subject) return fail(400, { error: 'Subject is required' });

		const itemsJson = data.get('items')?.toString() || '[]';
		let items: { description: string; quantity: number; unit_price: number }[] = [];
		try { items = JSON.parse(itemsJson); } catch { return fail(400, { error: 'Invalid line items' }); }

		try {
			// Saves only what changed, replaces line items if they differ, and logs the edit
			await updateInvoice(
				pb,
				params.id,
				{ client, number, subject, issue_date: issue_date ?? '', due_date: due_date ?? '', payment_terms, status, tax_percent, notes },
				items
			);
		} catch (e: unknown) {
			return fail(500, { error: pbErrorMessage(e, 'Failed to update invoice') });
		}

		return redirect(302, `/invoices/${params.id}`);
	}
};
