/**
 * Server-only mail utility.
 * Reads SMTP configuration from the `settings` PocketBase collection,
 * generates a PDF with Puppeteer, and sends it via nodemailer.
 */
import nodemailer from 'nodemailer';
import type PocketBase from 'pocketbase';
import type { Invoice, InvoiceItem, Client, Estimate, EstimateItem, GstFilingFrequency, HomeOfficeConfig } from './types.js';
import { getPreset } from './presets.js';
import { renderRichText, renderMultilineText, escapeHtmlAttr, isRichText, sanitizeRichText, richTextToPlainText } from './rich-text.js';
import { pbUrl } from '#lib/pb.server.js';
import { htmlToPdf } from '#lib/pdf.server.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SmtpSettings {
	id?: string;
	smtp_host: string;
	smtp_port: number;
	smtp_user: string;
	smtp_pass: string;
	smtp_from_name: string;
	smtp_from_email: string;
	/** Reply-To address for outgoing mail. Useful when the From address is send-only. */
	smtp_reply_to: string;
	/** BCC address copied on all outgoing invoice/estimate/reminder emails (empty = off). */
	smtp_bcc: string;
	smtp_secure: boolean;
	default_tax_percent?: number;
	/** Flat income tax rate (%) — used for estimates only when tax_province is empty. */
	income_tax_rate?: number;
	/** Two-letter province/territory code; enables bracket-based income tax + CPP/QPP estimates. */
	tax_province?: string;
	/** How often GST/HST returns are filed (empty = annual). */
	gst_filing_frequency?: GstFilingFrequency | '';
	/** Average exchange rates to CAD by year, for foreign revenue: {"2026": {"USD": 1.37}}. */
	fx_rates?: Record<string, Record<string, number>> | null;
	/** Business-use-of-home setup by year: {"2026": {home_area, workspace_area, business_time_percent, carryforward}}. */
	home_office?: Record<string, HomeOfficeConfig> | null;
	invoice_default_notes?: string;
	invoice_footer?: string;
	company_name?: string;
	company_address?: string;
	/** Sales-tax registration number (GST/HST), printed in the invoice/estimate PDF header. */
	tax_number?: string;
	brand_hue?: number;
	brand_theme?: string;
	/** Brand preset id from src/lib/presets.ts (empty = default Yield look). */
	brand_preset?: string;
	/** UI font choice from the curated list in src/lib/presets.ts (empty = preset default). */
	brand_font?: string;
	/** Filename of the uploaded app-chrome logo (sidebar/login — not the PDF logo). */
	app_logo?: string;
	/** Admin-supplied CSS appended after all app styles (escape hatch for full rebrands). */
	brand_custom_css?: string;
	default_currency?: string;
	/** Subject line template. Supports {invoice_number}, {subject}, {subject_suffix}, {client_name}, {company_name}. */
	email_subject?: string;
	/** Body template. Supports {invoice_number}, {subject}, {client_name}, {total}, {due_date}, {issue_date}, {company_name}. */
	email_body?: string;
	/** scrypt hash of the app password. Empty = no auth required. */
	app_password_hash?: string;
	/** Invoice number format template, e.g. "INV-{number}". Use {number} as the placeholder. */
	invoice_number_format?: string;
	/** The next invoice number to use when creating an invoice. Auto-increments after each creation. */
	invoice_next_number?: number;
	/** Estimate number format template, e.g. "EST-{number}". Use {number} as the placeholder. */
	estimate_number_format?: string;
	/** The next estimate number to use when creating an estimate. Auto-increments after each creation. */
	estimate_next_number?: number;
	/** Default hourly rate applied to new invoice line items. */
	default_hourly_rate?: number;
	/** Filename of the uploaded logo stored in PocketBase (empty string = no logo). */
	logo?: string;
	/** Custom app name shown in the sidebar and page titles (empty = "Yield"). */
	app_name?: string;
	/** Filename of the uploaded favicon stored in PocketBase (empty string = default). */
	favicon?: string;
	/** When true, the company name text is hidden in the PDF header (useful when the logo already contains the name). */
	logo_hide_company_name?: boolean;
	/** Harvest Account ID, saved on successful import so re-imports don't require re-entry. */
	harvest_account_id?: string;
	/** Harvest Personal Access Token, saved on successful import. */
	harvest_token?: string;
	/** When true, overdue invoices get automatic reminder emails. */
	reminders_enabled?: boolean;
	/** Days between reminder emails for the same invoice. */
	reminder_days?: number;
}

/**
 * Build a fully-qualified PocketBase file URL for the settings logo.
 * Returns an empty string if no logo is stored.
 */
export function buildLogoUrl(baseUrl: string, settingsId: string, logo: string | undefined): string {
	if (!logo || !settingsId) return '';
	const base = (baseUrl || 'http://localhost:8090').replace(/\/$/, '');
	return `${base}/api/files/yieldsetts01/${settingsId}/${logo}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmtCurrency(amount: number, currency = 'USD'): string {
	return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
}

function fmtDate(d: string): string {
	if (!d) return '—';
	return new Date(d).toLocaleDateString('en-US', {
		month: 'long',
		day: 'numeric',
		year: 'numeric'
	});
}

const escapeHtml = escapeHtmlAttr;

/**
 * The From header for outgoing mail. Passing nodemailer an object (rather than a
 * `"Name" <email>` string) keeps quotes or angle brackets in the name from being
 * parsed as extra addresses.
 */
export function fromAddress(smtp: Pick<SmtpSettings, 'smtp_from_name' | 'smtp_from_email'>) {
	return smtp.smtp_from_name
		? { name: smtp.smtp_from_name, address: smtp.smtp_from_email }
		: smtp.smtp_from_email;
}

/** Settings as sent to the browser: no stored secrets, only whether each one is set. */
export type BrowserSettings = Omit<SmtpSettings, 'smtp_pass' | 'harvest_token' | 'app_password_hash'> & {
	has_smtp_pass: boolean;
	has_harvest_token: boolean;
};

/**
 * Strips the SMTP password, Harvest token and app password hash from settings
 * before a `load` returns them. Page data is serialized into the HTML and
 * `__data.json`, so anything left in would be readable by script on the page.
 */
export function settingsForBrowser(settings: SmtpSettings | null): BrowserSettings | null {
	if (!settings) return null;
	const { smtp_pass, harvest_token, app_password_hash: _hash, ...rest } = settings;
	return { ...rest, has_smtp_pass: Boolean(smtp_pass), has_harvest_token: Boolean(harvest_token) };
}

/** Plain-text email body → minimal HTML, escaping each line. */
export function emailBodyHtml(text: string): string {
	return text
		.split('\n')
		.map((line) => (line.trim() === '' ? '<br>' : `<p style="margin:0 0 4px">${escapeHtml(line)}</p>`))
		.join('\n');
}

/**
 * text/plain and text/html parts for an email body. The body is HTML when it was written in
 * a RichTextarea (the send dialog or the settings template), otherwise plain text.
 */
export function emailBody(body: string): { text: string; html: string } {
	if (!isRichText(body)) return { text: body, html: emailBodyHtml(body) };
	const html = sanitizeRichText(body);
	return { text: richTextToPlainText(html), html };
}

/**
 * Page box + pagination rules shared by the invoice/estimate PDFs. Continuation pages get a
 * top margin (the first page runs edge-to-edge for the accent bar), the bottom margin holds
 * the repeating page footer, and rows / the totals block / notes aren't split across pages.
 */
const PDF_PAGE_CSS = `@page { size: A4; margin: 12mm 0 11mm; }
    @page :first { margin-top: 0; }
    body { zoom: 0.92; }
    table { width: 100%; border-collapse: collapse; }
    tr, .pdf-keep { break-inside: avoid; }
    .pdf-box { box-decoration-break: clone; -webkit-box-decoration-break: clone; }`;

/**
 * Repeating page footer, rendered by Chromium into each page's bottom margin (see
 * `extractPdfFooter`). It's drawn in a separate context without the page's styles or web
 * fonts, so everything is inline.
 */
function pdfFooterTemplate(companyName: string, number: string, c: ReturnType<typeof palette>): string {
	const text = `font-size:10px;color:${c.subtleFg};font-weight:500;`;
	return `<template id="pdf-footer">
    <div style="position:absolute;left:0;right:0;bottom:0;height:9mm;display:flex;justify-content:space-between;align-items:center;padding:0 44px;background:${c.muted};border-top:1px solid ${c.border};font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact;">
      <span style="${text}">${escapeHtml(companyName)}</span>
      <span style="${text}">${escapeHtml(number)} · Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
    </div>
  </template>`;
}

/** List/emphasis styles for rich-text item descriptions (the PDF template resets all margins/padding). */
const RICH_TEXT_PDF_CSS = `.rich-text ul, .rich-text ol { padding-left: 18px; margin: 3px 0; }
    .rich-text li > ul, .rich-text li > ol { margin: 1px 0; }
    .rich-text p { margin: 3px 0; }
    .rich-text code { font-family: ui-monospace, monospace; font-size: 0.9em; }
    .rich-text hr { border: none; border-top: 1px solid #ddd; margin: 5px 0; }
    .rich-text blockquote { border-left: 2px solid #ddd; padding-left: 8px; }`;

/** Labelled subject row for the invoice/estimate PDF; empty when there is no subject. */
function subjectBlock(subject: string | undefined, lbl: string, c: ReturnType<typeof palette>): string {
	const text = subject?.trim();
	if (!text) return '';
	return `<!-- Subject -->
    <div style="margin-bottom:22px;">
      <p style="${lbl}">Subject</p>
      <p style="font-size:14px;font-weight:600;color:${c.fg};line-height:1.35;">${escapeHtml(text)}</p>
    </div>`;
}

function palette(hue: number) {
	const h = hue;
	return {
		accent:       `oklch(0.58 0.15 ${h})`,   // used only for the top bar + accent dot
		fg:           `oklch(0.10 0.010 ${h})`,
		mutedFg:      `oklch(0.48 0.010 ${h})`,
		subtleFg:     `oklch(0.64 0.007 ${h})`,
		bg:           `#ffffff`,
		border:       `oklch(0.88 0.006 ${h})`,
		borderLight:  `oklch(0.93 0.004 ${h})`,
		muted:        `oklch(0.965 0.003 ${h})`,
		// status badges — neutral tones, color only for paid/overdue
		draftBg:    `oklch(0.930 0.004 ${h})`,  draftFg:    `oklch(0.38 0.012 ${h})`,
		sentBg:     `oklch(0.930 0.004 ${h})`,  sentFg:     `oklch(0.32 0.012 ${h})`,
		paidBg:     `oklch(0.915 0.08  145)`,   paidFg:     `oklch(0.30 0.16  145)`,
		overdueBg:  `oklch(0.930 0.06  20)`,    overdueFg:  `oklch(0.38 0.18  20)`,
		acceptedBg: `oklch(0.915 0.08  145)`,   acceptedFg: `oklch(0.28 0.18  145)`,
		declinedBg: `oklch(0.930 0.06  20)`,    declinedFg: `oklch(0.38 0.18  20)`,
		expiredBg:  `oklch(0.920 0.005 280)`,   expiredFg:  `oklch(0.40 0.015 280)`,
	};
}

function statusBadgeStyle(status: string, c: ReturnType<typeof palette>): string {
	const map: Record<string, { bg: string; fg: string }> = {
		draft:    { bg: c.draftBg,    fg: c.draftFg },
		sent:     { bg: c.sentBg,     fg: c.sentFg },
		paid:     { bg: c.paidBg,     fg: c.paidFg },
		overdue:  { bg: c.overdueBg,  fg: c.overdueFg },
		accepted: { bg: c.acceptedBg, fg: c.acceptedFg },
		declined: { bg: c.declinedBg, fg: c.declinedFg },
		expired:  { bg: c.expiredBg,  fg: c.expiredFg },
	};
	const colors = map[status] ?? { bg: c.draftBg, fg: c.draftFg };
	return `background:${colors.bg};color:${colors.fg};padding:4px 14px;border-radius:9999px;font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;`;
}

/** Sales-tax registration line for the PDF header, under the company address. */
function taxNumberLine(taxNumber: string, c: ReturnType<typeof palette>): string {
	return taxNumber
		? `<p style="font-size:11px;color:${c.mutedFg};margin-top:5px;line-height:1.6;">GST/HST No. ${escapeHtml(taxNumber)}</p>`
		: '';
}

/**
 * A document being emailed is issued, not a draft — the draft → sent advance only
 * happens after the send succeeds, so render the attached PDF as already sent.
 */
export function asIssued<T extends { status: string }>(doc: T): T {
	return doc.status === 'draft' ? { ...doc, status: 'sent' } : doc;
}

export function buildInvoiceHtml(
	invoice: Invoice & { expand?: { client?: Client } },
	items: InvoiceItem[],
	client: Client | null,
	opts?: { invoiceFooter?: string; companyName?: string; companyAddress?: string; taxNumber?: string; defaultNotes?: string; brandHue?: number; accentColor?: string; logoUrl?: string; hideCompanyName?: boolean }
): string {
	const hue = opts?.brandHue || 250;
	const c = palette(hue);
	if (opts?.accentColor) c.accent = opts.accentColor;
	const currency = client?.currency || 'USD';
	const companyName = opts?.companyName || 'Invoice';
	const companyAddress = opts?.companyAddress || '';
	const taxNumber = opts?.taxNumber || '';
	const logoUrl = opts?.logoUrl || '';
	const hideCompanyName = opts?.hideCompanyName ?? false;
	const subtotal = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
	const taxAmt = subtotal * (invoice.tax_percent / 100);
	const total = subtotal + taxAmt;

	const paidAmt = (invoice as Invoice & { paid_amount?: number }).paid_amount ?? 0;
	const remaining = Math.round((total - paidAmt) * 100) / 100;

	// ── Label / value helpers ──────────────────────────────────────────────
	const lbl = `font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};margin-bottom:5px;`;
	const val = `font-size:13px;font-weight:500;color:${c.fg};line-height:1.4;`;

	// ── Item rows ──────────────────────────────────────────────────────────
	const itemRows = items.map((i, idx) => {
		const rowBg = idx % 2 === 1 ? `background:${c.muted};` : '';
		return `
    <tr style="${rowBg}">
      <td style="padding:12px 28px 12px 24px;font-size:13px;color:${c.fg};border-bottom:1px solid ${c.borderLight};" class="rich-text">${renderRichText(i.description) || '—'}</td>
      <td style="padding:12px 16px;font-size:13px;color:${c.mutedFg};text-align:right;border-bottom:1px solid ${c.borderLight};${rowBg}">${escapeHtml(i.quantity)}</td>
      <td style="padding:12px 16px;font-size:13px;color:${c.mutedFg};text-align:right;border-bottom:1px solid ${c.borderLight};${rowBg}">${fmtCurrency(i.unit_price, currency)}</td>
      <td style="padding:12px 24px 12px 16px;font-size:13px;color:${c.fg};text-align:right;border-bottom:1px solid ${c.borderLight};font-weight:500;${rowBg}">${fmtCurrency(i.quantity * i.unit_price, currency)}</td>
    </tr>`;
	}).join('');

	// ── Totals block rows ──────────────────────────────────────────────────
	const rowLineStyle = `display:flex;justify-content:space-between;align-items:baseline;`;
	const subtotalRow = `<div style="${rowLineStyle}margin-bottom:8px;">
      <span style="font-size:12.5px;color:${c.mutedFg};">Subtotal</span>
      <span style="font-size:12.5px;color:${c.mutedFg};">${fmtCurrency(subtotal, currency)}</span>
    </div>`;
	const taxRow = invoice.tax_percent > 0
		? `<div style="${rowLineStyle}margin-bottom:8px;">
        <span style="font-size:12.5px;color:${c.mutedFg};">Tax (${escapeHtml(invoice.tax_percent)}%)</span>
        <span style="font-size:12.5px;color:${c.mutedFg};">${fmtCurrency(taxAmt, currency)}</span>
      </div>` : '';
	const partialRow = paidAmt > 0 && invoice.status !== 'paid'
		? `<div style="${rowLineStyle}margin-top:10px;margin-bottom:6px;">
          <span style="font-size:12.5px;color:${c.mutedFg};">Paid</span>
          <span style="font-size:12.5px;color:${c.mutedFg};">${fmtCurrency(paidAmt, currency)}</span>
        </div>
        <div style="${rowLineStyle}">
          <span style="font-size:13px;font-weight:600;color:${c.fg};">Balance Due</span>
          <span style="font-size:13px;font-weight:600;color:${c.fg};">${fmtCurrency(remaining, currency)}</span>
        </div>` : '';

	// ── Meta columns ─────────────────────────────────────────────────────
	const statusLabel = invoice.status.replace(/_/g, ' ').replace(/\b\w/g, (ch: string) => ch.toUpperCase());
	const metaHtml = `
    <div>
      <p style="${lbl}">Status</p>
      <span style="${statusBadgeStyle(invoice.status, c)}">${escapeHtml(statusLabel)}</span>
    </div>`;

	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Invoice ${escapeHtml(invoice.number)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    * { margin:0; padding:0; box-sizing:border-box; }
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      color: ${c.fg};
      background: ${c.bg};
      font-size: 14px;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
      font-synthesis: none;
    }
    ${PDF_PAGE_CSS}
    ${RICH_TEXT_PDF_CSS}
  </style>
</head>
<body>

  <!-- ═══ ACCENT TOP BAR ═══════════════════════════════════════════════ -->
  <div style="height:4px;background:${c.accent};"></div>

  <!-- ═══ HEADER ═══════════════════════════════════════════════════════ -->
  <div style="padding:32px 44px 26px;display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1px solid ${c.border};">
    <!-- Company -->
    <div>
      ${logoUrl ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(companyName)} logo" style="max-height:56px;max-width:180px;width:auto;height:auto;display:block;object-fit:contain;${hideCompanyName ? '' : 'margin-bottom:8px;'}" />` : ''}
      ${hideCompanyName ? '' : `<p style="font-size:20px;font-weight:700;color:${c.fg};letter-spacing:-0.3px;line-height:1.1;">${escapeHtml(companyName)}</p>`}
      ${companyAddress ? `<div style="font-size:11px;color:${c.mutedFg};margin-top:5px;line-height:1.6;">${renderMultilineText(companyAddress)}</div>` : ''}
      ${taxNumberLine(taxNumber, c)}
    </div>
    <!-- Invoice label + number + issue date -->
    <div style="text-align:right;">
      <p style="font-size:10px;font-weight:600;color:${c.subtleFg};letter-spacing:0.14em;text-transform:uppercase;margin-bottom:4px;">Invoice</p>
      <p style="font-size:17px;font-weight:600;color:${c.fg};letter-spacing:0.01em;">${escapeHtml(invoice.number)}</p>
      ${invoice.issue_date ? `<p style="font-size:11px;color:${c.mutedFg};margin-top:6px;">Issued ${fmtDate(invoice.issue_date)}</p>` : ''}
    </div>
  </div>

  <!-- ═══ BODY ══════════════════════════════════════════════════════════ -->
  <div style="padding:28px 44px 0;">

    ${subjectBlock(invoice.subject, lbl, c)}

    <!-- Billed-to + Due Date + Meta row -->
    <div style="display:flex;gap:36px;margin-bottom:30px;">
      <!-- Billed To -->
      <div style="flex:2;min-width:0;">
        <p style="${lbl}">Billed To</p>
        ${client
          ? `<p style="font-size:14px;font-weight:600;color:${c.fg};line-height:1.35;">${escapeHtml(client.name)}</p>
             ${client.email    ? `<p style="font-size:12px;color:${c.mutedFg};margin-top:3px;">${escapeHtml(client.email)}</p>` : ''}
             ${client.address  ? `<div style="font-size:12px;color:${c.mutedFg};margin-top:5px;line-height:1.6;">${renderMultilineText(client.address)}</div>` : ''}`
          : `<p style="color:${c.mutedFg};">—</p>`}
      </div>
      <!-- Due Date -->
      <div style="flex:1;min-width:0;">
        <p style="${lbl}">Due Date</p>
        <span style="${val}">${fmtDate(invoice.due_date)}</span>
      </div>
      <!-- Status -->
      <div style="flex:1;min-width:0;display:grid;grid-template-columns:1fr;gap:28px;align-content:start;">
        ${metaHtml}
      </div>
    </div>

    <!-- ── Line items table ── -->
    <div>

      <table style="border:1px solid ${c.border};">
        <thead>
          <tr style="background:${c.muted};">
            <th style="padding:10px 24px;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};text-align:left;border-bottom:1px solid ${c.border};">Description</th>
            <th style="padding:10px 16px;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};text-align:right;border-bottom:1px solid ${c.border};">Hours</th>
            <th style="padding:10px 16px;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};text-align:right;border-bottom:1px solid ${c.border};">Rate</th>
            <th style="padding:10px 24px 10px 16px;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};text-align:right;border-bottom:1px solid ${c.border};">Amount</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>

      <div class="pdf-keep" style="border:1px solid ${c.border};border-top:none;">
      <!-- Totals -->
      <div style="display:flex;justify-content:flex-end;background:${c.muted};">
        <div style="width:280px;padding:18px 24px 18px 20px;">
          ${subtotalRow}
          ${taxRow}
          <div style="height:1px;background:${c.border};margin:8px 0 10px;"></div>
          <div style="${rowLineStyle}margin-bottom:0;">
            <span style="font-size:13.5px;font-weight:600;color:${c.fg};">Total</span>
            <span style="font-size:13.5px;font-weight:600;color:${c.fg};">${fmtCurrency(total, currency)}</span>
          </div>
          ${partialRow}
        </div>
      </div>

      <!-- Amount Due strip -->
      <div style="border-top:1px solid ${c.border};padding:16px 24px;display:flex;justify-content:space-between;align-items:center;background:${c.bg};">
        <span style="font-size:10px;font-weight:600;color:${c.subtleFg};letter-spacing:0.12em;text-transform:uppercase;">${paidAmt > 0 && invoice.status !== 'paid' ? 'Balance Due' : 'Amount Due'}</span>
        <span style="font-size:20px;font-weight:700;color:${c.fg};letter-spacing:-0.3px;">${fmtCurrency(paidAmt > 0 && invoice.status !== 'paid' ? remaining : total, currency)}</span>
      </div>
      </div>

    </div><!-- /table block -->

  </div><!-- /body pad -->

  <!-- ═══ NOTES / FOOTER ═══════════════════════════════════════════════ -->
  <div style="padding:0 44px;">
    ${invoice.notes || opts?.defaultNotes ? `
    <div class="pdf-keep pdf-box" style="margin-top:24px;padding:16px 20px;border:1px solid ${c.borderLight};">
      <p style="${lbl}margin-bottom:6px;">Notes</p>
      <div style="font-size:12.5px;color:${c.mutedFg};line-height:1.7;">${renderMultilineText(invoice.notes || opts?.defaultNotes)}</div>
    </div>` : ''}

    ${opts?.invoiceFooter ? `
    <div style="margin-top:${invoice.notes || opts?.defaultNotes ? '16px' : '24px'};padding-top:0;">
      <div style="font-size:10px;color:${c.subtleFg};line-height:1.75;">${renderMultilineText(opts.invoiceFooter)}</div>
    </div>` : ''}
  </div>

  <!-- ═══ PAGE FOOTER ══════════════════════════════════════════════════ -->
  ${pdfFooterTemplate(companyName, invoice.number, c)}

</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Build a full A4 HTML document for a given estimate (used for PDF + preview). */
export function buildEstimateHtml(
	estimate: Estimate & { expand?: { client?: Client } },
	items: EstimateItem[],
	client: Client | null,
	opts?: { estimateFooter?: string; companyName?: string; companyAddress?: string; taxNumber?: string; defaultNotes?: string; brandHue?: number; accentColor?: string; logoUrl?: string; hideCompanyName?: boolean }
): string {
	const hue = opts?.brandHue || 250;
	const c = palette(hue);
	if (opts?.accentColor) c.accent = opts.accentColor;
	const currency = client?.currency || 'USD';
	const companyName = opts?.companyName || 'Estimate';
	const companyAddress = opts?.companyAddress || '';
	const taxNumber = opts?.taxNumber || '';
	const logoUrl = opts?.logoUrl || '';
	const hideCompanyName = opts?.hideCompanyName ?? false;
	const subtotal = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
	const taxAmt = subtotal * (estimate.tax_percent / 100);
	const total = subtotal + taxAmt;

	const lbl = `font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};margin-bottom:5px;`;
	const val = `font-size:13px;font-weight:500;color:${c.fg};line-height:1.4;`;

	const itemRows = items.map((i, idx) => {
		const rowBg = idx % 2 === 1 ? `background:${c.muted};` : '';
		return `
    <tr style="${rowBg}">
      <td style="padding:12px 28px 12px 24px;font-size:13px;color:${c.fg};border-bottom:1px solid ${c.borderLight};" class="rich-text">${renderRichText(i.description) || '—'}</td>
      <td style="padding:12px 16px;font-size:13px;color:${c.mutedFg};text-align:right;border-bottom:1px solid ${c.borderLight};${rowBg}">${escapeHtml(i.quantity)}</td>
      <td style="padding:12px 16px;font-size:13px;color:${c.mutedFg};text-align:right;border-bottom:1px solid ${c.borderLight};${rowBg}">${fmtCurrency(i.unit_price, currency)}</td>
      <td style="padding:12px 24px 12px 16px;font-size:13px;color:${c.fg};text-align:right;border-bottom:1px solid ${c.borderLight};font-weight:500;${rowBg}">${fmtCurrency(i.quantity * i.unit_price, currency)}</td>
    </tr>`;
	}).join('');

	const rowLineStyle = `display:flex;justify-content:space-between;align-items:baseline;`;
	const subtotalRow = `<div style="${rowLineStyle}margin-bottom:8px;">
      <span style="font-size:12.5px;color:${c.mutedFg};">Subtotal</span>
      <span style="font-size:12.5px;color:${c.mutedFg};">${fmtCurrency(subtotal, currency)}</span>
    </div>`;
	const taxRow = estimate.tax_percent > 0
		? `<div style="${rowLineStyle}margin-bottom:8px;">
        <span style="font-size:12.5px;color:${c.mutedFg};">Tax (${escapeHtml(estimate.tax_percent)}%)</span>
        <span style="font-size:12.5px;color:${c.mutedFg};">${fmtCurrency(taxAmt, currency)}</span>
      </div>` : '';

	const statusLabel = estimate.status.replace(/_/g, ' ').replace(/\b\w/g, (ch: string) => ch.toUpperCase());
	const metaHtml = `
    <div>
      <p style="${lbl}">Status</p>
      <span style="${statusBadgeStyle(estimate.status, c)}">${escapeHtml(statusLabel)}</span>
    </div>`;

	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Estimate ${escapeHtml(estimate.number)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    * { margin:0; padding:0; box-sizing:border-box; }
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      color: ${c.fg};
      background: ${c.bg};
      font-size: 14px;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
      font-synthesis: none;
    }
    ${PDF_PAGE_CSS}
    ${RICH_TEXT_PDF_CSS}
  </style>
</head>
<body>

  <div style="height:4px;background:${c.accent};"></div>

  <div style="padding:32px 44px 26px;display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1px solid ${c.border};">
    <div>
      ${logoUrl ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(companyName)} logo" style="max-height:56px;max-width:180px;width:auto;height:auto;display:block;object-fit:contain;${hideCompanyName ? '' : 'margin-bottom:8px;'}" />` : ''}
      ${hideCompanyName ? '' : `<p style="font-size:20px;font-weight:700;color:${c.fg};letter-spacing:-0.3px;line-height:1.1;">${escapeHtml(companyName)}</p>`}
      ${companyAddress ? `<div style="font-size:11px;color:${c.mutedFg};margin-top:5px;line-height:1.6;">${renderMultilineText(companyAddress)}</div>` : ''}
      ${taxNumberLine(taxNumber, c)}
    </div>
    <div style="text-align:right;">
      <p style="font-size:10px;font-weight:600;color:${c.subtleFg};letter-spacing:0.14em;text-transform:uppercase;margin-bottom:4px;">Estimate</p>
      <p style="font-size:17px;font-weight:600;color:${c.fg};letter-spacing:0.01em;">${escapeHtml(estimate.number)}</p>
      ${estimate.issue_date ? `<p style="font-size:11px;color:${c.mutedFg};margin-top:6px;">Issued ${fmtDate(estimate.issue_date)}</p>` : ''}
    </div>
  </div>

  <div style="padding:28px 44px 0;">
    ${subjectBlock(estimate.subject, lbl, c)}
    <div style="display:flex;gap:36px;margin-bottom:30px;">
      <div style="flex:2;min-width:0;">
        <p style="${lbl}">Prepared For</p>
        ${client
          ? `<p style="font-size:14px;font-weight:600;color:${c.fg};line-height:1.35;">${escapeHtml(client.name)}</p>
             ${client.email    ? `<p style="font-size:12px;color:${c.mutedFg};margin-top:3px;">${escapeHtml(client.email)}</p>` : ''}
             ${client.address  ? `<div style="font-size:12px;color:${c.mutedFg};margin-top:5px;line-height:1.6;">${renderMultilineText(client.address)}</div>` : ''}`
          : `<p style="color:${c.mutedFg};">—</p>`}
      </div>
      <div style="flex:1;min-width:0;">
        <p style="${lbl}">Valid Until</p>
        <span style="${val}">${fmtDate(estimate.expiry_date)}</span>
      </div>
      <div style="flex:1;min-width:0;display:grid;grid-template-columns:1fr;gap:28px;align-content:start;">
        ${metaHtml}
      </div>
    </div>

    <div>
      <table style="border:1px solid ${c.border};">
        <thead>
          <tr style="background:${c.muted};">
            <th style="padding:10px 24px;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};text-align:left;border-bottom:1px solid ${c.border};">Description</th>
            <th style="padding:10px 16px;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};text-align:right;border-bottom:1px solid ${c.border};">Hours</th>
            <th style="padding:10px 16px;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};text-align:right;border-bottom:1px solid ${c.border};">Rate</th>
            <th style="padding:10px 24px 10px 16px;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:0.10em;color:${c.subtleFg};text-align:right;border-bottom:1px solid ${c.border};">Amount</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>

      <div class="pdf-keep" style="border:1px solid ${c.border};border-top:none;">
      <div style="display:flex;justify-content:flex-end;background:${c.muted};">
        <div style="width:280px;padding:18px 24px 18px 20px;">
          ${subtotalRow}
          ${taxRow}
          <div style="height:1px;background:${c.border};margin:8px 0 10px;"></div>
          <div style="${rowLineStyle}margin-bottom:0;">
            <span style="font-size:13.5px;font-weight:600;color:${c.fg};">Total</span>
            <span style="font-size:13.5px;font-weight:600;color:${c.fg};">${fmtCurrency(total, currency)}</span>
          </div>
        </div>
      </div>

      <div style="border-top:1px solid ${c.border};padding:16px 24px;display:flex;justify-content:space-between;align-items:center;background:${c.bg};">
        <span style="font-size:10px;font-weight:600;color:${c.subtleFg};letter-spacing:0.12em;text-transform:uppercase;">Estimate Total</span>
        <span style="font-size:20px;font-weight:700;color:${c.fg};letter-spacing:-0.3px;">${fmtCurrency(total, currency)}</span>
      </div>
      </div>
    </div>
  </div>

  <div style="padding:0 44px;">
    ${estimate.notes || opts?.defaultNotes ? `
    <div class="pdf-keep pdf-box" style="margin-top:24px;padding:16px 20px;border:1px solid ${c.borderLight};">
      <p style="${lbl}margin-bottom:6px;">Notes</p>
      <div style="font-size:12.5px;color:${c.mutedFg};line-height:1.7;">${renderMultilineText(estimate.notes || opts?.defaultNotes)}</div>
    </div>` : ''}
    ${opts?.estimateFooter ? `
    <div style="margin-top:${estimate.notes || opts?.defaultNotes ? '16px' : '24px'};">
      <div style="font-size:10px;color:${c.subtleFg};line-height:1.75;">${renderMultilineText(opts.estimateFooter)}</div>
    </div>` : ''}
  </div>

  ${pdfFooterTemplate(companyName, estimate.number, c)}

</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Load (or return defaults for) SMTP settings from PocketBase. */
export async function getSmtpSettings(pb: PocketBase): Promise<SmtpSettings | null> {
	try {
		const list = await pb.collection('settings').getList(1, 1);
		if (list.items.length === 0) return null;
		const r = list.items[0];
		return {
			id: r.id,
			smtp_host: r.smtp_host ?? '',
			smtp_port: r.smtp_port || 587,
			smtp_user: r.smtp_user ?? '',
			smtp_pass: r.smtp_pass ?? '',
			smtp_from_name: r.smtp_from_name ?? '',
			smtp_from_email: r.smtp_from_email ?? '',
			smtp_reply_to: r.smtp_reply_to ?? '',
			smtp_bcc: r.smtp_bcc ?? '',
			smtp_secure: r.smtp_secure ?? false,
			default_tax_percent: r.default_tax_percent ?? 5,
			income_tax_rate: r.income_tax_rate ?? 0,
			tax_province: r.tax_province ?? '',
			gst_filing_frequency: r.gst_filing_frequency ?? '',
			fx_rates: r.fx_rates && typeof r.fx_rates === 'object' ? r.fx_rates : null,
			home_office: r.home_office && typeof r.home_office === 'object' ? r.home_office : null,
			invoice_default_notes: r.invoice_default_notes ?? '',
			invoice_footer: r.invoice_footer ?? '',
			company_name: r.company_name ?? '',
			company_address: r.company_address ?? '',
			tax_number: r.tax_number ?? '',
			brand_hue: r.brand_hue || 250,
			brand_theme: r.brand_theme ?? '',
			brand_preset: r.brand_preset ?? '',
			brand_font: r.brand_font ?? '',
			app_logo: r.app_logo ?? '',
			brand_custom_css: r.brand_custom_css ?? '',
			default_currency: r.default_currency ?? '',
			email_subject: r.email_subject ?? '',
			email_body: r.email_body ?? '',
			app_password_hash: r.app_password_hash ?? '',
			invoice_number_format: r.invoice_number_format ?? '',
			invoice_next_number: r.invoice_next_number ?? 0,
			estimate_number_format: r.estimate_number_format ?? '',
			estimate_next_number: r.estimate_next_number ?? 0,
			default_hourly_rate: r.default_hourly_rate ?? 0,
			logo: r.logo ?? '',
			app_name: r.app_name ?? '',
			favicon: r.favicon ?? '',
			logo_hide_company_name: r.logo_hide_company_name ?? false,
			harvest_account_id: r.harvest_account_id ?? '',
			harvest_token: r.harvest_token ?? '',
			reminders_enabled: r.reminders_enabled ?? false,
			reminder_days: r.reminder_days || 7
		};
	} catch {
		return null;
	}
}

/**
 * Default email templates used when none are configured in Settings.
 */
export const DEFAULT_EMAIL_SUBJECT = 'Invoice {invoice_number}{subject_suffix}';
export const DEFAULT_EMAIL_BODY =
	`Hi {client_name},

Please find attached invoice {invoice_number} for {total}.

{due_date_line}Thank you for your business.`;

export const DEFAULT_ESTIMATE_EMAIL_SUBJECT = 'Estimate {estimate_number}{subject_suffix}';
export const DEFAULT_ESTIMATE_EMAIL_BODY =
	`Hi {client_name},

Please find attached estimate {estimate_number} for {total}.

{expiry_date_line}Thank you for the opportunity — please let us know if you have any questions.`;

/**
 * Template vars for an invoice's or estimate's optional subject. {subject_suffix} renders as
 * " — <subject>" or nothing, so templates don't leave a dangling separator
 * when the invoice has no subject (same idea as {due_date_line}).
 */
export function subjectVars(subject: string | undefined | null): { subject: string; subject_suffix: string } {
	const s = subject?.trim() ?? '';
	return { subject: s, subject_suffix: s ? ` — ${s}` : '' };
}

/**
 * Replace {placeholder} tokens in a template string. In a rich-text (HTML) template the
 * values are escaped and their line breaks become `<br>`.
 */
export function interpolateEmailTemplate(
	template: string,
	vars: Record<string, string>
): string {
	const html = isRichText(template);
	return template.replace(/\{(\w+)\}/g, (_, key) => {
		const value = vars[key] ?? '';
		return html ? escapeHtml(value).replace(/\n/g, '<br>') : value;
	});
}

interface SendInvoiceEmailOptions {
	pb: PocketBase;
	invoiceId: string;
	/** Primary recipient email, or an array of recipient emails. */
	toEmail: string | string[];
	toName: string;
	/** Extra message body written above the PDF note. */
	message?: string;
}

/**
 * Generate a PDF for the given invoice and email it as an attachment.
 * Throws on configuration or send error.
 */
export async function sendInvoiceEmail({
	pb,
	invoiceId,
	toEmail,
	toName,
	message
}: SendInvoiceEmailOptions): Promise<void> {
	// 1. Load SMTP settings
	const smtp = await getSmtpSettings(pb);
	if (!smtp || !smtp.smtp_host) {
		throw new Error('SMTP is not configured. Go to Settings → Email to set it up.');
	}
	if (!smtp.smtp_from_email) {
		throw new Error('SMTP "from" email is not configured.');
	}

	// 2. Load invoice data
	const [invoice, items] = await Promise.all([
		pb
			.collection('invoices')
			.getOne<Invoice & { expand?: { client?: Client } }>(invoiceId, { expand: 'client' }),
		pb
			.collection('invoice_items')
			.getFullList<InvoiceItem>({ filter: pb.filter('invoice = {:invoice}', { invoice: invoiceId }), sort: 'created' })
	]);
	const client = invoice.expand?.client ?? null;

	// 3. Generate PDF
	const logoUrl = buildLogoUrl(pbUrl(), smtp.id ?? '', smtp.logo);
	const html = buildInvoiceHtml(asIssued(invoice), items, client, {
		invoiceFooter: smtp.invoice_footer,
		companyName: smtp.company_name || smtp.smtp_from_name || undefined,
		companyAddress: smtp.company_address || undefined,
		taxNumber: smtp.tax_number || undefined,
		defaultNotes: smtp.invoice_default_notes || undefined,
		brandHue: smtp.brand_hue || 250,
		accentColor: getPreset(smtp.brand_preset).pdfAccent,
		logoUrl: logoUrl || undefined,
		hideCompanyName: smtp.logo_hide_company_name
	});
	const pdfBuffer = await htmlToPdf(html, { allowedUrls: logoUrl ? [logoUrl] : [] });

	// 4. Build email
	const fromField = fromAddress(smtp);

	const currency = client?.currency || 'USD';
	const subtotal = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
	const total = subtotal * (1 + invoice.tax_percent / 100);

	const companyName = smtp.company_name || smtp.smtp_from_name || '';
	const vars: Record<string, string> = {
		invoice_number: invoice.number,
		...subjectVars(invoice.subject),
		client_name: toName || (client?.name ?? ''),
		total: fmtCurrency(total, currency),
		due_date: fmtDate(invoice.due_date),
		issue_date: fmtDate(invoice.issue_date),
		company_name: companyName,
		due_date_line: invoice.due_date ? `Due date: ${fmtDate(invoice.due_date)}\n\n` : ''
	};

	// Subject — use configured template or fall back to default
	const subjectTemplate = smtp.email_subject?.trim() || DEFAULT_EMAIL_SUBJECT;
	const subject = interpolateEmailTemplate(subjectTemplate, vars);

	// Body — if caller supplies a custom message use it verbatim,
	// otherwise render the settings template (or fall back to default)
	const bodyText = message
		? message
		: interpolateEmailTemplate(smtp.email_body?.trim() || DEFAULT_EMAIL_BODY, vars);

	const body = emailBody(bodyText);

	// 5. Send
	const transporter = nodemailer.createTransport({
		host: smtp.smtp_host,
		port: smtp.smtp_port,
		secure: smtp.smtp_secure,
		auth: smtp.smtp_user ? { user: smtp.smtp_user, pass: smtp.smtp_pass } : undefined
	});

	await transporter.sendMail({
		from: fromField,
		replyTo: smtp.smtp_reply_to || undefined,
		bcc: smtp.smtp_bcc || undefined,
		to: Array.isArray(toEmail) ? toEmail.join(', ') : toEmail,
		subject,
		text: body.text,
		html: body.html,
		attachments: [
			{
				filename: `invoice-${invoice.number}.pdf`,
				content: pdfBuffer,
				contentType: 'application/pdf'
			}
		]
	});
}

interface SendEstimateEmailOptions {
	pb: PocketBase;
	estimateId: string;
	toEmail: string | string[];
	toName: string;
	message?: string;
}

/**
 * Generate a PDF for the given estimate and email it as an attachment.
 * Throws on configuration or send error.
 */
export async function sendEstimateEmail({
	pb,
	estimateId,
	toEmail,
	toName,
	message
}: SendEstimateEmailOptions): Promise<void> {
	const smtp = await getSmtpSettings(pb);
	if (!smtp || !smtp.smtp_host) {
		throw new Error('SMTP is not configured. Go to Settings → Email to set it up.');
	}
	if (!smtp.smtp_from_email) {
		throw new Error('SMTP "from" email is not configured.');
	}

	const [estimate, items] = await Promise.all([
		pb
			.collection('estimates')
			.getOne<Estimate & { expand?: { client?: Client } }>(estimateId, { expand: 'client' }),
		pb
			.collection('estimate_items')
			.getFullList<EstimateItem>({ filter: pb.filter('estimate = {:estimate}', { estimate: estimateId }), sort: 'created' })
	]);
	const client = estimate.expand?.client ?? null;

	const logoUrl = buildLogoUrl(pbUrl(), smtp.id ?? '', smtp.logo);
	const html = buildEstimateHtml(asIssued(estimate), items, client, {
		estimateFooter: smtp.invoice_footer,
		companyName: smtp.company_name || smtp.smtp_from_name || undefined,
		companyAddress: smtp.company_address || undefined,
		taxNumber: smtp.tax_number || undefined,
		defaultNotes: smtp.invoice_default_notes || undefined,
		brandHue: smtp.brand_hue || 250,
		accentColor: getPreset(smtp.brand_preset).pdfAccent,
		logoUrl: logoUrl || undefined,
		hideCompanyName: smtp.logo_hide_company_name
	});

	const pdfBuffer = await htmlToPdf(html, { allowedUrls: logoUrl ? [logoUrl] : [] });

	const fromField = fromAddress(smtp);

	const currency = client?.currency || 'USD';
	const subtotal = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
	const total = subtotal * (1 + estimate.tax_percent / 100);

	const companyName = smtp.company_name || smtp.smtp_from_name || '';
	const vars: Record<string, string> = {
		estimate_number: estimate.number,
		...subjectVars(estimate.subject),
		client_name: toName || (client?.name ?? ''),
		total: fmtCurrency(total, currency),
		expiry_date: fmtDate(estimate.expiry_date),
		issue_date: fmtDate(estimate.issue_date),
		company_name: companyName,
		expiry_date_line: estimate.expiry_date ? `Valid until: ${fmtDate(estimate.expiry_date)}\n\n` : ''
	};

	const subject = interpolateEmailTemplate(DEFAULT_ESTIMATE_EMAIL_SUBJECT, vars);
	const bodyText = message
		? message
		: interpolateEmailTemplate(DEFAULT_ESTIMATE_EMAIL_BODY, vars);

	const body = emailBody(bodyText);

	const transporter = nodemailer.createTransport({
		host: smtp.smtp_host,
		port: smtp.smtp_port,
		secure: smtp.smtp_secure,
		auth: smtp.smtp_user ? { user: smtp.smtp_user, pass: smtp.smtp_pass } : undefined
	});

	await transporter.sendMail({
		from: fromField,
		replyTo: smtp.smtp_reply_to || undefined,
		bcc: smtp.smtp_bcc || undefined,
		to: Array.isArray(toEmail) ? toEmail.join(', ') : toEmail,
		subject,
		text: body.text,
		html: body.html,
		attachments: [
			{
				filename: `estimate-${estimate.number}.pdf`,
				content: pdfBuffer,
				contentType: 'application/pdf'
			}
		]
	});
}
