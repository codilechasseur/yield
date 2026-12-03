<script lang="ts">
	import { page } from '$app/state';
	import { Check, ShieldAlert } from 'lucide-svelte';
	import FormAlert from '$lib/components/FormAlert.svelte';
	import Logo from '$lib/components/Logo.svelte';
	import type { PageData, ActionData } from './$types.js';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	const error = $derived(form?.error ?? data.error);
</script>

<svelte:head>
	<title>{data.clientName ? `Connect ${data.clientName}` : 'Connect an app'} — {page.data.appName}</title>
</svelte:head>

<div class="min-h-screen flex items-center justify-center p-4" style="background-color: var(--color-background)">
	<main
		class="w-full max-w-md rounded-2xl border p-8 shadow-sm"
		style="background-color: var(--color-card); border-color: var(--color-border)"
	>
		<div class="flex items-center gap-2.5 mb-8">
			<Logo class="w-8 h-8" />
			<div>
				<p class="text-xl font-bold tracking-tight leading-none" style="color: var(--color-primary)">{page.data.appName}</p>
				<p class="text-xs mt-0.5" style="color: var(--color-muted-foreground)">Invoice Manager</p>
			</div>
		</div>

		{#if !data.clientName}
			<h1 class="text-lg font-semibold mb-2" style="color: var(--color-foreground)">Can’t connect this app</h1>
			<FormAlert message={error} />
			<p class="text-sm mt-4" style="color: var(--color-muted-foreground)">
				<a href="/" class="underline underline-offset-2" style="color: var(--color-primary)">Back to {page.data.appName}</a>
			</p>
		{:else}
			<h1 class="text-lg font-semibold mb-1" style="color: var(--color-foreground)">Connect {data.clientName}</h1>
			<p class="text-sm mb-6" style="color: var(--color-muted-foreground)">
				<strong style="color: var(--color-foreground)">{data.clientName}</strong> wants to use your {page.data.appName} data.
			</p>

			<FormAlert message={form?.error} />

			<form method="POST">
				<div class="rounded-lg border p-4 mb-5 space-y-4" style="border-color: var(--color-border)">
					<div class="flex gap-3">
						<Check size={16} class="mt-0.5 shrink-0" style="color: var(--color-primary)" aria-hidden="true" />
						<div>
							<p class="text-sm font-medium" style="color: var(--color-foreground)">See your business data</p>
							<p class="text-xs mt-0.5" style="color: var(--color-muted-foreground)">Clients, contacts, invoices and payments.</p>
						</div>
					</div>

					{#if data.canRequestWrite}
						<div class="flex gap-3">
							<input
								id="allow-write"
								name="allow_write"
								type="checkbox"
								checked
								class="mt-0.5 h-4 w-4 shrink-0"
								style="accent-color: var(--color-primary)"
								aria-describedby="allow-write-help"
							/>
							<div>
								<label for="allow-write" class="text-sm font-medium" style="color: var(--color-foreground)">Allow changes</label>
								<p id="allow-write-help" class="text-xs mt-0.5" style="color: var(--color-muted-foreground)">
									Create clients and invoices, edit them, record payments and email invoices to clients.
									Uncheck for read-only access.
								</p>
							</div>
						</div>
					{/if}
				</div>

				<p class="flex gap-2 text-xs mb-6" style="color: var(--color-muted-foreground)">
					<ShieldAlert size={14} class="mt-px shrink-0" aria-hidden="true" />
					<span>
						Only continue if you started this from {data.clientName}. You’ll be sent back to
						<strong style="color: var(--color-foreground)">{data.destination}</strong>. You can disconnect it any time in
						System Settings → AI assistants.
					</span>
				</p>

				<div class="space-y-2">
					<button
						type="submit"
						name="decision"
						value="allow"
						class="w-full px-4 py-2.5 rounded-lg text-sm font-semibold transition-opacity hover:opacity-90"
						style="background-color: var(--color-primary); color: var(--color-primary-foreground)"
					>
						Allow access
					</button>
					<button
						type="submit"
						name="decision"
						value="deny"
						class="w-full px-4 py-2.5 rounded-lg border text-sm font-medium transition-colors hover:bg-muted"
						style="border-color: var(--color-border); color: var(--color-foreground)"
					>
						Cancel
					</button>
				</div>
			</form>
		{/if}
	</main>
</div>
