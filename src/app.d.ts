// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
	const __APP_VERSION__: string;

	namespace App {
		// interface Error {}
		interface Locals {
			authed: boolean;
			authEnabled: boolean;
			/**
			 * Set by the OAuth consent page: the CSP source of the validated redirect
			 * URI, which hooks.server.ts adds to that response's form-action.
			 */
			formActionSource?: string | null;
		}
		// interface PageData {}
		// interface PageState {}
		// interface Platform {}
	}
}

export {};
