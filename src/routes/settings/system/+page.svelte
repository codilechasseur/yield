<script lang="ts">
	import { page } from '$app/state';
	import { enhance } from '$app/forms';
	import { untrack } from 'svelte';
	import { Lock, Save, Server, FileUp, Bug, HardDrive, Download, Trash2, ArrowLeft, Check, Bot, Copy } from 'lucide-svelte';
	import FormAlert from '$lib/components/FormAlert.svelte';
	import { addToast } from '$lib/toasts.svelte.js';
	import { debugState, setDebugEnabled } from '$lib/debug.svelte.js';
	import type { PageData, ActionData } from './$types.js';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// ── SMTP field state ──────────────────────────────────────────────────
	let smtpHost      = $state(untrack(() => data.smtp?.smtp_host ?? ''));
	let smtpPort      = $state<number>(untrack(() => data.smtp?.smtp_port || 587));
	let smtpUser      = $state(untrack(() => data.smtp?.smtp_user ?? ''));
	// The saved password never reaches the browser: the field stays blank and
	// a blank submit keeps it (see saveSmtp).
	let smtpPass      = $state('');
	let smtpPassSaved = $state(untrack(() => data.smtp?.has_smtp_pass ?? false));
	let smtpFromName  = $state(untrack(() => data.smtp?.smtp_from_name ?? ''));
	let smtpFromEmail = $state(untrack(() => data.smtp?.smtp_from_email ?? ''));
	let smtpReplyTo   = $state(untrack(() => data.smtp?.smtp_reply_to ?? ''));
	let smtpBcc       = $state(untrack(() => data.smtp?.smtp_bcc ?? ''));
	let smtpSecure    = $state(untrack(() => data.smtp?.smtp_secure ?? false));
	let showPass      = $state(false);
	let smtpSaving    = $state(false);
	let testSending   = $state(false);
	let testTo        = $state('');

	// ── Security state ────────────────────────────────────────────────────
	let passwordSaving = $state(false);
	let showNewPass    = $state(false);

	// ── Data import / reset state ─────────────────────────────────────────
	let harvestAccountId = $state(untrack(() => data.smtp?.harvest_account_id ?? ''));
	let harvestToken     = $state('');
	const harvestTokenSaved = $derived(data.smtp?.has_harvest_token ?? false);
	let importing   = $state(false);
	let importOpen  = $state(false);
	let resetOpen   = $state(false);
	let resetting   = $state(false);
	let resetCheck1 = $state(false);
	let resetCheck2 = $state(false);
	let resetCheck3 = $state(false);
	let resetReady  = $derived(resetCheck1 && resetCheck2 && resetCheck3);

	// ── Backup state ──────────────────────────────────────────────────────
	let creatingBackup = $state(false);
	let deletingBackup = $state<string | null>(null);

	// ── AI assistants state ───────────────────────────────────────────────
	let disconnectingApp = $state<string | null>(null);

	async function copyMcpUrl() {
		try {
			await navigator.clipboard.writeText(data.mcpUrl);
			addToast('Connector URL copied');
		} catch {
			addToast('Couldn’t copy — select the URL and copy it instead.', 'error');
		}
	}

	/** "Dec 3, 2026" from an ISO or PocketBase date string. */
	function fmtDay(value: string): string {
		const d = new Date(value.replace(' ', 'T'));
		return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
	}

	// ── Dirty tracking ─────────────────────────────────────────────────────────
	let smtpSavedSnapshot = $state(untrack(() => ({
		smtpHost:      data.smtp?.smtp_host ?? '',
		smtpPort:      data.smtp?.smtp_port || 587,
		smtpUser:      data.smtp?.smtp_user ?? '',
		smtpPass:      '',
		smtpFromName:  data.smtp?.smtp_from_name ?? '',
		smtpFromEmail: data.smtp?.smtp_from_email ?? '',
		smtpReplyTo:   data.smtp?.smtp_reply_to ?? '',
		smtpBcc:       data.smtp?.smtp_bcc ?? '',
		smtpSecure:    data.smtp?.smtp_secure ?? false,
	})));

	let smtpDirty = $derived(
		smtpHost      !== smtpSavedSnapshot.smtpHost      ||
		smtpPort      !== smtpSavedSnapshot.smtpPort      ||
		smtpUser      !== smtpSavedSnapshot.smtpUser      ||
		smtpPass      !== smtpSavedSnapshot.smtpPass      ||
		smtpFromName  !== smtpSavedSnapshot.smtpFromName  ||
		smtpFromEmail !== smtpSavedSnapshot.smtpFromEmail ||
		smtpReplyTo   !== smtpSavedSnapshot.smtpReplyTo   ||
		smtpBcc       !== smtpSavedSnapshot.smtpBcc       ||
		smtpSecure    !== smtpSavedSnapshot.smtpSecure
	);

	function markSmtpClean() {
		smtpSavedSnapshot.smtpHost      = smtpHost;
		smtpSavedSnapshot.smtpPort      = smtpPort;
		smtpSavedSnapshot.smtpUser      = smtpUser;
		if (smtpPass) smtpPassSaved = true;
		smtpPass = '';
		smtpSavedSnapshot.smtpPass      = '';
		smtpSavedSnapshot.smtpFromName  = smtpFromName;
		smtpSavedSnapshot.smtpFromEmail = smtpFromEmail;
		smtpSavedSnapshot.smtpReplyTo   = smtpReplyTo;
		smtpSavedSnapshot.smtpBcc       = smtpBcc;
		smtpSavedSnapshot.smtpSecure    = smtpSecure;
	}

</script>

<svelte:head>
	<title>System Settings — {page.data.appName}</title>
</svelte:head>

<div class="max-w-5xl mx-auto">

	<!-- ── Page header ──────────────────────────────────────────────── -->
	<div class="mb-6">
		<h2 class="text-2xl font-bold" style="color: var(--color-foreground)">System Settings</h2>
		<p class="mt-1 text-sm" style="color: var(--color-muted-foreground)">Server configuration, security, data, and backups. Business preferences live in <a href="/settings" class="underline underline-offset-2" style="color: var(--color-primary)">Settings</a>.</p>
		<nav aria-label="System settings sections" class="mt-4 flex flex-wrap gap-2">
			{#each [['#smtp', 'SMTP'], ['#security', 'Security'], ['#assistants', 'AI assistants'], ['#data', 'Data'], ['#backup', 'Backups'], ['#debug', 'Debug']] as [href, label]}
				<a
					{href}
					class="px-3 py-1.5 rounded-full border text-xs font-medium transition-colors hover:bg-muted"
					style="border-color: var(--color-border); color: var(--color-muted-foreground)"
				>{label}</a>
			{/each}
		</nav>
	</div>

	<div class="space-y-14 pb-24">

			<!-- ════════════════════════════════════════════════════════
			     SMTP
			     ════════════════════════════════════════════════════════ -->
			<section id="smtp" class="scroll-mt-6 space-y-6">
				<h3 class="text-base font-semibold" style="color: var(--color-foreground)">SMTP</h3>

				<div class="rounded-xl border p-4 md:p-6" style="background-color: var(--color-card); border-color: var(--color-border)">
					<div class="flex items-center gap-2 mb-1">
						<Server size={16} style="color: var(--color-primary)" aria-hidden="true" />
						<h4 class="font-semibold" style="color: var(--color-foreground)">SMTP Server</h4>
					</div>
					<p class="text-sm mb-5" style="color: var(--color-muted-foreground)">Configure a third-party SMTP service to send invoices directly to clients. What the emails say is set in <a href="/settings#email" class="underline underline-offset-2" style="color: var(--color-primary)">Settings → Email</a>.</p>

					<FormAlert message={form?.smtpError ?? null} class="mb-4" />
					{#if form?.smtpSuccess}
						<div class="mb-4 text-sm px-3 py-2 rounded-lg" style="background-color: var(--color-accent); color: var(--color-primary)">SMTP settings saved.</div>
					{/if}

					<form
						id="smtp-save-form"
						method="POST"
						action="?/saveSmtp"
						class="space-y-4"
						use:enhance={() => {
							smtpSaving = true;
							return async ({ update, result }) => {
								smtpSaving = false;
								await update({ reset: false });
							if (result.type === 'success') { markSmtpClean(); addToast('SMTP settings saved'); }
								else if (result.type === 'failure') addToast((result.data as any)?.smtpError ?? 'Failed to save SMTP settings', 'error');
							};
						}}
					>
						<!-- host + port -->
						<div class="grid grid-cols-3 gap-3">
							<div class="col-span-2 flex flex-col gap-1">
								<label for="smtp-host" class="text-xs font-medium" style="color: var(--color-muted-foreground)">SMTP Host</label>
								<input
									id="smtp-host"
									name="smtp_host"
									type="text"
									placeholder="smtp.example.com"
									bind:value={smtpHost}
									class="px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
							</div>
							<div class="flex flex-col gap-1">
								<label for="smtp-port" class="text-xs font-medium" style="color: var(--color-muted-foreground)">Port</label>
								<input
									id="smtp-port"
									name="smtp_port"
									type="number"
									min="1" max="65535"
									placeholder="587"
									bind:value={smtpPort}
									class="px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2 font-mono"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
							</div>
						</div>

						<!-- user + pass -->
						<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
							<div class="flex flex-col gap-1">
								<label for="smtp-user" class="text-xs font-medium" style="color: var(--color-muted-foreground)">Username / API key</label>
								<input
									id="smtp-user"
									name="smtp_user"
									type="text"
									autocomplete="off"
									placeholder="user@example.com"
									bind:value={smtpUser}
									class="px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
							</div>
							<div class="flex flex-col gap-1">
								<label for="smtp-pass" class="text-xs font-medium" style="color: var(--color-muted-foreground)">Password / Secret</label>
								<div class="relative">
									<input
										id="smtp-pass"
										name="smtp_pass"
										type={showPass ? 'text' : 'password'}
										autocomplete="new-password"
										placeholder={smtpPassSaved ? 'Saved — leave blank to keep' : '••••••••'}
										bind:value={smtpPass}
										class="w-full px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2 pr-16"
										style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
									/>
									<button
										type="button"
										onclick={() => (showPass = !showPass)}
										class="absolute right-2 top-1/2 -translate-y-1/2 text-xs px-1.5 py-0.5 rounded"
										style="color: var(--color-muted-foreground)"
									>{showPass ? 'Hide' : 'Show'}</button>
								</div>
							</div>
						</div>

						<!-- from name + from email -->
						<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
							<div class="flex flex-col gap-1">
								<label for="smtp-from-name" class="text-xs font-medium" style="color: var(--color-muted-foreground)">From Name</label>
								<input
									id="smtp-from-name"
									name="smtp_from_name"
									type="text"
									placeholder="Your Name or Company"
									bind:value={smtpFromName}
									class="px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
							</div>
							<div class="flex flex-col gap-1">
								<label for="smtp-from-email" class="text-xs font-medium" style="color: var(--color-muted-foreground)">From Email</label>
								<input
									id="smtp-from-email"
									name="smtp_from_email"
									type="email"
									placeholder="invoices@example.com"
									bind:value={smtpFromEmail}
									class="px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
							</div>
						</div>

						<!-- reply-to + bcc -->
						<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
							<div class="flex flex-col gap-1">
								<label for="smtp-reply-to" class="text-xs font-medium" style="color: var(--color-muted-foreground)">Reply-To Email <span class="font-normal">(optional)</span></label>
								<input
									id="smtp-reply-to"
									name="smtp_reply_to"
									type="email"
									placeholder="you@example.com"
									bind:value={smtpReplyTo}
									class="px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
								<p class="text-xs mt-0.5" style="color: var(--color-muted-foreground)">Where client replies go. Set this if the From address can't receive mail.</p>
							</div>
							<div class="flex flex-col gap-1">
								<label for="smtp-bcc" class="text-xs font-medium" style="color: var(--color-muted-foreground)">BCC Email <span class="font-normal">(optional)</span></label>
								<input
									id="smtp-bcc"
									name="smtp_bcc"
									type="email"
									placeholder="you@example.com"
									bind:value={smtpBcc}
									class="px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
								<p class="text-xs mt-0.5" style="color: var(--color-muted-foreground)">Gets a blind copy of every invoice, estimate, and reminder email — handy for verifying delivery.</p>
							</div>
						</div>

						<!-- SSL toggle -->
						<input type="hidden" name="smtp_secure" value={smtpSecure ? 'on' : 'off'} />
						<div class="flex items-center gap-3">
							<button
								id="smtp-secure"
								type="button"
								role="switch"
								aria-label="Use SSL/TLS (port 465)"
								aria-checked={smtpSecure}
								onclick={() => smtpSecure = !smtpSecure}
								class="relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus-visible:outline focus-visible:outline-offset-2"
								style={smtpSecure
									? 'background-color: var(--color-primary); outline-color: var(--color-primary)'
									: 'background-color: var(--color-muted); outline-color: var(--color-primary)'}
							>
								<span
									aria-hidden="true"
									class="pointer-events-none inline-block size-5 rounded-full shadow-sm ring-0 transition-transform"
									style="background-color: white; transform: translateX({smtpSecure ? '20px' : '0px'})"
								></span>
							</button>
							<label for="smtp-secure" class="text-sm cursor-pointer" style="color: var(--color-foreground)">Use SSL/TLS (port 465)</label>
						</div>

						<div>
							<button
								type="submit"
								disabled={smtpSaving}
							class="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all disabled:opacity-50"
							style={smtpDirty
								? 'background-color: var(--color-primary); color: var(--color-primary-foreground)'
								: 'background-color: var(--color-muted); color: var(--color-muted-foreground); opacity: 0.6'}
							>
								<Save size={14} aria-hidden="true" />
								{smtpSaving ? 'Saving…' : 'Save SMTP settings'}
							</button>
						</div>
					</form>

					<!-- Test email (separate form) -->
					<div class="mt-6 pt-6 border-t" style="border-color: var(--color-border)">
						<h5 class="text-sm font-semibold mb-1" style="color: var(--color-foreground)">Send a test email</h5>
						<p class="text-xs mb-3" style="color: var(--color-muted-foreground)">Save your settings first, then enter an address to verify delivery.</p>

						<FormAlert message={form?.testSuccess ? 'Test email sent!' : null} variant="success" class="mb-3" />
						<FormAlert message={form?.testError ?? null} class="mb-3" />

						<form
							method="POST"
							action="?/testSmtp"
							class="flex gap-2"
							use:enhance={() => {
								testSending = true;
								return async ({ update }) => {
									testSending = false;
									await update({ reset: false });
								};
							}}
						>
							<input
								name="test_to"
								type="email"
								placeholder="you@example.com"
								bind:value={testTo}
								class="flex-1 px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2"
								style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
							/>
							<button
								type="submit"
								disabled={testSending || !testTo.trim()}
								class="px-4 py-2 rounded-lg border text-sm font-medium transition-colors hover:bg-muted disabled:opacity-40"
								style="border-color: var(--color-border); color: var(--color-foreground)"
							>
								{testSending ? 'Sending…' : 'Send test'}
							</button>
						</form>
					</div>
				</div>

			</section>

			<!-- ════════════════════════════════════════════════════════
			     SECURITY
			     ════════════════════════════════════════════════════════ -->
			<section id="security" class="scroll-mt-6 space-y-6">
				<h3 class="text-base font-semibold" style="color: var(--color-foreground)">Security</h3>

				<div class="rounded-xl border p-4 md:p-6" style="background-color: var(--color-card); border-color: var(--color-border)">
					<div class="flex items-center gap-2 mb-1">
						<Lock size={16} style="color: var(--color-primary)" />
						<h4 class="font-semibold" style="color: var(--color-foreground)">Password Protection</h4>
					</div>
					<p class="text-sm mb-1" style="color: var(--color-muted-foreground)">
						Everyone must sign in with this password before viewing the app.
					</p>
					<p class="text-xs mb-5" style="color: var(--color-muted-foreground)">
						Changing the password signs out every other browser and device, and disconnects AI assistants.
					</p>

					<form
						id="security-save-form"
						method="POST"
						action="?/setPassword"
						class="flex flex-col sm:flex-row sm:items-end gap-3"
						use:enhance={() => {
							passwordSaving = true;
							return async ({ update, result }) => {
								passwordSaving = false;
								if (result.type === 'success') {
									addToast('Password saved.');
								} else if (result.type === 'failure') {
									addToast((result.data as any)?.passwordError ?? 'Failed to save password.', 'error');
								}
								await update({ reset: true });
							};
						}}
					>
						{#if data.hasPassword}
							<div class="flex-1">
								<label for="current-password-input" class="block text-xs font-medium mb-1.5" style="color: var(--color-muted-foreground)">
									Current password
								</label>
								<input
									id="current-password-input"
									name="current_password"
									type="password"
									required
									autocomplete="current-password"
									class="w-full px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
							</div>
						{/if}
						<div class="flex-1">
							<label for="password-input" class="block text-xs font-medium mb-1.5" style="color: var(--color-muted-foreground)">
								{data.hasPassword ? 'New password' : 'Password'}
							</label>
							<div class="relative">
								<input
									id="password-input"
									name="password"
									type={showNewPass ? 'text' : 'password'}
									placeholder="Min. 8 characters"
									required
									minlength="8"
									autocomplete="new-password"
									class="w-full px-3 py-2 pr-14 rounded-lg border text-sm outline-none focus:ring-2"
									style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
								/>
								<button type="button" onclick={() => (showNewPass = !showNewPass)}
									class="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-medium hover:opacity-70"
									style="color: var(--color-muted-foreground)">{showNewPass ? 'Hide' : 'Show'}</button>
							</div>
						</div>
						<button
							type="submit"
							disabled={passwordSaving}
							class="w-full sm:w-auto px-4 py-2 rounded-lg text-sm font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
							style="background-color: var(--color-primary); color: var(--color-primary-foreground)"
						>
							{passwordSaving ? 'Saving…' : data.hasPassword ? 'Update password' : 'Set password'}
						</button>
					</form>

				</div>
			</section>

			<!-- ════════════════════════════════════════════════════════
			     AI ASSISTANTS
			     ════════════════════════════════════════════════════════ -->
			<section id="assistants" class="scroll-mt-6 space-y-6">
				<h3 class="text-base font-semibold" style="color: var(--color-foreground)">AI assistants</h3>

				<div class="rounded-xl border p-4 md:p-6" style="background-color: var(--color-card); border-color: var(--color-border)">
					<div class="flex items-center gap-2 mb-1">
						<Bot size={16} style="color: var(--color-primary)" aria-hidden="true" />
						<h4 class="font-semibold" style="color: var(--color-foreground)">Connect Claude or another MCP client</h4>
					</div>
					<p class="text-sm mb-5" style="color: var(--color-muted-foreground)">
						Ask about overdue invoices, create invoices or record payments from a chat. The assistant signs in
						through {page.data.appName}: you approve each connection with your password and choose whether it may make changes.
					</p>

					<label for="mcp-url" class="block text-xs font-medium mb-1.5" style="color: var(--color-muted-foreground)">Connector URL</label>
					<div class="flex gap-2 mb-5">
						<input
							id="mcp-url"
							type="text"
							readonly
							value={data.mcpUrl}
							onfocus={(e) => e.currentTarget.select()}
							class="flex-1 min-w-0 px-3 py-2 rounded-lg border text-sm font-mono outline-none focus:ring-2"
							style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
						/>
						<button
							type="button"
							onclick={copyMcpUrl}
							class="flex items-center gap-1.5 px-3 py-2 rounded-lg border text-sm font-medium transition-colors hover:bg-muted"
							style="border-color: var(--color-border); color: var(--color-foreground)"
						>
							<Copy size={14} aria-hidden="true" /> Copy
						</button>
					</div>

					<ul class="text-sm space-y-2 mb-6 list-disc pl-5" style="color: var(--color-muted-foreground)">
						<li>
							<strong style="color: var(--color-foreground)">Claude (web, desktop, mobile):</strong> Settings → Connectors →
							Add custom connector, paste the URL, then click Connect and approve.
						</li>
						<li>
							<strong style="color: var(--color-foreground)">Claude Code:</strong>
							<code class="text-xs break-all">claude mcp add --transport http yield {data.mcpUrl}</code>, then run
							<code class="text-xs">/mcp</code> to sign in.
						</li>
						<li>The URL must be reachable from the assistant — for Claude on the web, that means from the internet.</li>
					</ul>

					<h5 class="text-sm font-semibold mb-2" style="color: var(--color-foreground)">Connected apps</h5>
					{#if data.connectedApps.length === 0}
						<p class="text-sm" style="color: var(--color-muted-foreground)">No assistants are connected.</p>
					{:else}
						<ul class="divide-y rounded-lg border" style="border-color: var(--color-border)" aria-label="Connected apps">
							{#each data.connectedApps as app (app.id)}
								<li class="flex flex-wrap items-center gap-3 px-4 py-3" style="border-color: var(--color-border)">
									<div class="flex-1 min-w-48">
										<p class="text-sm font-medium" style="color: var(--color-foreground)">
											{app.name}
											<span class="ml-1.5 text-xs font-normal px-2 py-0.5 rounded-full border" style="border-color: var(--color-border); color: var(--color-muted-foreground)">
												{app.canWrite ? 'Read & write' : 'Read only'}
											</span>
										</p>
										<p class="text-xs mt-0.5" style="color: var(--color-muted-foreground)">
											Connected {fmtDay(app.connected)} · {app.lastUsed ? `last used ${fmtDay(app.lastUsed)}` : 'not used yet'}
										</p>
									</div>
									<form
										method="POST"
										action="?/disconnectApp"
										use:enhance={() => {
											disconnectingApp = app.id;
											return async ({ result, update }) => {
												disconnectingApp = null;
												if (result.type === 'success') addToast(`${app.name} disconnected`);
												else if (result.type === 'failure') addToast((result.data as any)?.appError ?? 'Failed to disconnect.', 'error');
												await update();
											};
										}}
									>
										<input type="hidden" name="id" value={app.id} />
										<button
											type="submit"
											disabled={disconnectingApp === app.id}
											aria-label="Disconnect {app.name}"
											class="px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors hover:bg-muted disabled:opacity-50"
											style="border-color: var(--color-border); color: var(--color-destructive)"
										>
											{disconnectingApp === app.id ? 'Disconnecting…' : 'Disconnect'}
										</button>
									</form>
								</li>
							{/each}
						</ul>
					{/if}
				</div>
			</section>

			<!-- ════════════════════════════════════════════════════════
			     DATA
			     ════════════════════════════════════════════════════════ -->
			<section id="data" class="scroll-mt-6 space-y-6">
				<h3 class="text-base font-semibold" style="color: var(--color-foreground)">Data</h3>

				<!-- Data Import -->
				<details
					id="import"
					class="rounded-xl border overflow-hidden"
					style="background-color: var(--color-card); border-color: var(--color-border)"
					bind:open={importOpen}
				>
					<summary class="flex items-center justify-between px-4 md:px-6 py-5 cursor-pointer list-none select-none">
						<div>
							<div class="flex items-center gap-2">
								<FileUp size={16} style="color: var(--color-primary)" aria-hidden="true" />
								<h4 class="font-semibold" style="color: var(--color-foreground)">Data Import</h4>
							</div>
							<p class="text-sm mt-0.5" style="color: var(--color-muted-foreground)">
								Import clients and invoices directly from the Harvest API
							</p>
						</div>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							width="18" height="18" viewBox="0 0 24 24"
							fill="none" stroke="currentColor" stroke-width="2"
							stroke-linecap="round" stroke-linejoin="round"
							style="color: var(--color-muted-foreground); transition: transform 0.2s; transform: rotate({importOpen ? 90 : 0}deg)"
						>
							<path d="m9 18 6-6-6-6"/>
						</svg>
					</summary>

					<div class="px-4 md:px-6 pb-4 md:pb-6 pt-5 border-t" style="border-color: var(--color-border)">
						<p class="text-sm mb-1" style="color: var(--color-muted-foreground)">
							Enter your Harvest credentials below. Clients (with emails), invoices, and line items will be
							created automatically. Safe to re-run: existing invoices have their status and paid amount
							synced from Harvest, and existing clients with a blank email will have their email backfilled.
							Credentials are saved after a successful import.
						</p>
						<p class="text-xs mb-5" style="color: var(--color-muted-foreground)">
							Find your Account ID and Personal Access Token at
							<a href="https://id.getharvest.com/developers" target="_blank" rel="noopener noreferrer" class="underline underline-offset-2" style="color: var(--color-primary)">id.getharvest.com/developers</a>.
						</p>

						{#if form?.importSuccess}
							{@const allSkipped = (form.importStats?.invCreated ?? 0) === 0 && (form.importStats?.invUpdated ?? 0) === 0 && (form.importStats?.invSkipped ?? 0) > 0}
							<div class="mb-5 p-4 rounded-lg" style="background-color: {allSkipped ? 'color-mix(in srgb, var(--color-destructive) 10%, transparent)' : 'var(--color-accent)'}">
								<p class="text-sm font-semibold mb-2" style="color: var(--color-foreground)">
									{allSkipped ? 'Import finished — nothing was created' : 'Import complete ✓'}
								</p>
								<ul class="text-sm space-y-0.5" style="color: var(--color-muted-foreground)">
									<li>Clients: {form.importStats?.clientsCreated} created, {form.importStats?.clientsSkipped} already existed</li>
									<li>Contacts: {form.importStats?.contactsCreated} created, {form.importStats?.contactsSkipped} already existed</li>
									<li>
										Invoices: {form.importStats?.invCreated} created,
										{form.importStats?.invUpdated} updated,
										{form.importStats?.invSkipped} skipped{form.importStats?.invFailed
											? `, ${form.importStats.invFailed} failed`
											: ''}
									</li>
									{#if (form.importStats?.invSkipped ?? 0) > 0}
										<li class="pl-3 text-xs mt-1 space-y-0.5">
											{#if form.importStats?.skipDuplicate}<div>↳ {form.importStats.skipDuplicate} already exist (duplicate)</div>{/if}
											{#if form.importStats?.skipNoClient}<div>↳ {form.importStats.skipNoClient} no matching client found</div>{/if}
											{#if form.importStats?.skipMissingFields}<div>↳ {form.importStats.skipMissingFields} missing ID or client name</div>{/if}
										</li>
									{/if}
								</ul>
								{#if form.importStats?.errors?.length}
									<ul class="mt-3 space-y-1 text-xs font-mono" style="color: var(--color-destructive)">
										{#each form.importStats.errors as err}<li>{err}</li>{/each}
									</ul>
								{/if}
							</div>
						{/if}

						<FormAlert message={form?.importError ?? null} class="mb-5" />

						<form
							method="POST"
							action="?/harvestImport"
							class="space-y-4"
							use:enhance={() => {
								importing = true;
								return async ({ update }) => {
									importing = false;
									await update();
								};
							}}
						>
							<div class="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-lg">
								<div>
									<label for="harvest-account-id" class="block text-xs font-medium mb-1.5" style="color: var(--color-muted-foreground)">
										Account ID
									</label>
									<input
										id="harvest-account-id"
										name="harvest_account_id"
										type="text"
										placeholder="123456"
										required
										bind:value={harvestAccountId}
										class="w-full text-sm rounded-lg border px-3 py-2 outline-none focus:ring-2"
										style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
									/>
								</div>
								<div>
									<label for="harvest-token" class="block text-xs font-medium mb-1.5" style="color: var(--color-muted-foreground)">
										Personal Access Token
									</label>
									<input
										id="harvest-token"
										name="harvest_token"
										type="password"
										placeholder={harvestTokenSaved ? 'Saved — leave blank to reuse' : 'your-token'}
										required={!harvestTokenSaved}
										bind:value={harvestToken}
										class="w-full text-sm rounded-lg border px-3 py-2 outline-none focus:ring-2"
										style="background: var(--color-background); border-color: var(--color-border); color: var(--color-foreground)"
									/>
								</div>
							</div>
							<button
								type="submit"
								disabled={importing}
								class="px-4 py-2 rounded-lg text-sm font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
								style="background-color: var(--color-primary); color: var(--color-primary-foreground)"
							>
								{importing ? 'Importing…' : 'Import from Harvest'}
							</button>
						</form>

						<!-- Reset panel -->
						{#if data.clientCount > 0}
							<div class="mt-8 pt-6 border-t" style="border-color: var(--color-border)">
								<details class="rounded-lg border overflow-hidden" style="border-color: var(--color-destructive)" ontoggle={(e) => resetOpen = (e.target as HTMLDetailsElement).open}>
									<summary
										class="flex items-center justify-between px-4 py-3 cursor-pointer list-none select-none text-sm font-medium"
										style="color: var(--color-destructive); background-color: color-mix(in srgb, var(--color-destructive) 8%, transparent)"
									>
										<span>Reset all data…</span>
										<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24"
											fill="none" stroke="currentColor" stroke-width="2.5"
											stroke-linecap="round" stroke-linejoin="round"
											style="transition: transform 0.2s; transform: rotate({resetOpen ? 90 : 0}deg)"
										>
											<path d="m9 18 6-6-6-6"/>
										</svg>
									</summary>

									<div class="px-4 py-4 border-t space-y-4" style="border-color: var(--color-destructive)">
										<p class="text-sm font-semibold" style="color: var(--color-destructive)">
											⚠ This will permanently delete all business data — clients, contacts, invoices, line items, estimates, expenses, and tax payments. Settings (SMTP config, Harvest credentials, logo, and app password) are kept. There is no undo.
										</p>

										<div class="space-y-2">
											{#each [
												{ label: 'I understand all clients, contacts, invoices, and line items will be permanently deleted.' },
												{ label: 'I understand all estimates, expenses, and tax payments will be permanently deleted.' },
												{ label: 'I understand this cannot be undone and I have a backup if needed.' }
											] as item, i}
												<label class="flex items-start gap-3 cursor-pointer select-none">
													<input
														type="checkbox"
														class="mt-0.5 h-4 w-4 rounded shrink-0 cursor-pointer"
														style="accent-color: var(--color-destructive)"
														checked={i === 0 ? resetCheck1 : i === 1 ? resetCheck2 : resetCheck3}
														onchange={() => {
															if (i === 0) resetCheck1 = !resetCheck1;
															else if (i === 1) resetCheck2 = !resetCheck2;
															else resetCheck3 = !resetCheck3;
														}}
													/>
													<span class="text-sm" style="color: var(--color-foreground)">{item.label}</span>
												</label>
											{/each}
										</div>

										<form
											method="POST"
											action="?/resetData"
											use:enhance={() => {
												resetting = true;
												return async ({ update, result }) => {
													resetting = false;
													resetCheck1 = false;
													resetCheck2 = false;
													resetCheck3 = false;
													if (result.type === 'success') addToast('All business data deleted. Settings were kept.');
													else if (result.type === 'failure') addToast((result.data as any)?.resetError ?? 'Reset failed.', 'error');
													await update();
												};
											}}
										>
											<button
												type="submit"
												disabled={!resetReady || resetting}
												class="px-4 py-2 rounded-lg text-sm font-medium transition-opacity hover:opacity-90 disabled:opacity-30 disabled:cursor-not-allowed"
												style="background-color: var(--color-destructive); color: white"
											>
												{resetting ? 'Deleting…' : 'Delete everything'}
											</button>
										</form>
									</div>
								</details>
							</div>
						{/if}
					</div>
				</details>
			</section>

			<!-- ════════════════════════════════════════════════════════
			     BACKUPS
			     ════════════════════════════════════════════════════════ -->
			<section id="backup" class="scroll-mt-6 space-y-6">
				<h3 class="text-base font-semibold" style="color: var(--color-foreground)">Backups</h3>

				<div class="rounded-xl border p-4 md:p-5" style="background-color: var(--color-card); border-color: var(--color-border)">
					<div class="flex items-center gap-2 mb-1">
						<HardDrive size={16} style="color: var(--color-primary)" aria-hidden="true" />
						<h4 class="font-semibold" style="color: var(--color-foreground)">Database backups</h4>
					</div>
					<p class="text-sm mb-4" style="color: var(--color-muted-foreground)">
						Create a full backup of your PocketBase database. Backups are stored on the server and can be downloaded or deleted here.
					</p>

					{#if data.backupsMissingCreds}
						<p class="text-sm rounded-lg px-3 py-2 mb-4" style="background: var(--color-muted, #f8fafc); color: var(--color-muted-foreground)">
							Backup management requires superuser credentials. Set the <code>PB_ADMIN_EMAIL</code> and <code>PB_ADMIN_PASSWORD</code> environment variables to enable this feature.
						</p>
					{:else if data.backupsError}
						<p class="text-sm rounded-lg px-3 py-2 mb-4" style="background: var(--color-destructive-muted, #fef2f2); color: var(--color-destructive, #dc2626)">
							{data.backupsError}
						</p>
					{/if}

					<form
						method="POST"
						action="?/createBackup"
						use:enhance={() => {
							creatingBackup = true;
							return async ({ update, result }) => {
								creatingBackup = false;
								if (result.type === 'success') {
									addToast('Backup created');
								} else if (result.type === 'failure') {
									addToast((result.data as any)?.backupError ?? 'Failed to create backup', 'error');
								}
								await update();
							};
						}}
					>
						<button
							type="submit"
							disabled={creatingBackup || data.backupsMissingCreds}
							class="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
							style="background-color: var(--color-primary); color: var(--color-primary-foreground)"
						>
							<HardDrive size={14} aria-hidden="true" />
							{creatingBackup ? 'Creating…' : 'Create backup now'}
						</button>
					</form>

					{#if data.backups && data.backups.length > 0}
						<div class="mt-5 overflow-x-auto">
							<table class="w-full text-sm">
								<thead>
									<tr style="border-bottom: 1px solid var(--color-border)">
										<th scope="col" class="text-left py-2 pr-4 font-medium" style="color: var(--color-muted-foreground)">Filename</th>
										<th scope="col" class="text-left py-2 pr-4 font-medium" style="color: var(--color-muted-foreground)">Size</th>
										<th scope="col" class="text-left py-2 pr-4 font-medium" style="color: var(--color-muted-foreground)">Created</th>
										<th scope="col" class="text-right py-2 font-medium" style="color: var(--color-muted-foreground)">Actions</th>
									</tr>
								</thead>
								<tbody>
									{#each data.backups as backup (backup.key)}
										<tr style="border-bottom: 1px solid var(--color-border)">
											<td class="py-2 pr-4" style="color: var(--color-foreground)">{backup.key}</td>
											<td class="py-2 pr-4" style="color: var(--color-muted-foreground)">
												{backup.size < 1024 * 1024
													? `${(backup.size / 1024).toFixed(1)} KB`
													: `${(backup.size / (1024 * 1024)).toFixed(1)} MB`}
											</td>
											<td class="py-2 pr-4" style="color: var(--color-muted-foreground)">
												{new Date(backup.modified).toLocaleString()}
											</td>
											<td class="py-2 text-right">
												<div class="flex items-center justify-end gap-2">
													<a
														href="/api/backup/{encodeURIComponent(backup.key)}"
														download={backup.key}
														class="flex items-center gap-1 text-xs font-medium px-2.5 py-1 rounded-lg border transition-opacity hover:opacity-70"
														style="color: var(--color-primary); border-color: var(--color-border)"
													>
														<Download size={12} aria-hidden="true" />
														Download
													</a>
													<form
														method="POST"
														action="?/deleteBackup"
														use:enhance={() => {
															deletingBackup = backup.key;
															return async ({ update, result }) => {
																deletingBackup = null;
																if (result.type === 'success') {
																	addToast('Backup deleted');
																} else if (result.type === 'failure') {
																	addToast((result.data as any)?.backupError ?? 'Failed to delete backup', 'error');
																}
																await update();
															};
														}}
													>
														<input type="hidden" name="key" value={backup.key} />
														<button
															type="submit"
															disabled={deletingBackup === backup.key}
															aria-label="Delete backup {backup.key}"
															class="flex items-center gap-1 text-xs font-medium px-2.5 py-1 rounded-lg border transition-opacity hover:opacity-70 disabled:opacity-40"
															style="color: var(--color-destructive, #dc2626); border-color: var(--color-border)"
														>
															<Trash2 size={12} aria-hidden="true" />
															Delete
														</button>
													</form>
												</div>
											</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{:else if !data.backupsError}
						<p class="mt-4 text-sm" style="color: var(--color-muted-foreground)">No backups yet. Click "Create backup now" to create your first one.</p>
					{/if}
				</div>
			</section>

			<!-- ════════════════════════════════════════════════════════
			     DEBUG
			     ════════════════════════════════════════════════════════ -->
			<section id="debug" class="scroll-mt-6 space-y-6">
				<h3 class="text-base font-semibold" style="color: var(--color-foreground)">Debug</h3>

				<div class="rounded-xl border p-4 md:p-5" style="background-color: var(--color-card); border-color: var(--color-border)">
					<div class="flex items-center gap-2 mb-1">
						<Bug size={16} style="color: var(--color-primary)" aria-hidden="true" />
						<h4 class="font-semibold" style="color: var(--color-foreground)">Debug logging</h4>
					</div>
					<p class="text-sm mb-5" style="color: var(--color-muted-foreground)">
						Captures toasts, JavaScript errors, and unhandled promise rejections. View the live log on the dedicated Debug page.
					</p>

					<div class="flex flex-wrap items-center justify-between gap-4">
						<div class="flex items-center gap-3">
							<button
								id="debug-enabled"
								type="button"
								role="switch"
								aria-label="Enable debug mode"
								aria-checked={debugState.enabled}
								onclick={() => setDebugEnabled(!debugState.enabled)}
								class="relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus-visible:outline focus-visible:outline-offset-2"
								style={debugState.enabled
									? 'background-color: var(--color-primary); outline-color: var(--color-primary)'
									: 'background-color: var(--color-muted); outline-color: var(--color-primary)'}
							>
								<span
									aria-hidden="true"
									class="pointer-events-none inline-block size-5 rounded-full shadow-sm ring-0 transition-transform"
									style="background-color: white; transform: translateX({debugState.enabled ? '20px' : '0px'})"
								></span>
							</button>
							<label for="debug-enabled" class="text-sm font-medium" style="color: var(--color-foreground)">
								{debugState.enabled ? 'Enabled' : 'Disabled'}
							</label>
						</div>

						{#if debugState.enabled}
							<a
								href="/debug"
								class="flex items-center gap-1.5 text-sm font-medium underline-offset-2 hover:underline transition-opacity hover:opacity-80"
								style="color: var(--color-primary)"
							>
								<Bug size={14} aria-hidden="true" />
								View debug log
							</a>
						{/if}
					</div>
				</div>
			</section>
	</div>
</div>

