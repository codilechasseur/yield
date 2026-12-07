import { defineEnvVars } from '@sveltejs/kit/env';

/** Accepts a missing value: each caller below handles `undefined` itself. */
const optional = (input: string | undefined) => input;

// Read when the server starts (not inlined at build time), so one Docker image
// serves every install. All optional on purpose: the app falls back or answers
// 503 with a clear message instead of refusing to boot.
export const variables = defineEnvVars({
	APP_PASSWORD: {
		description: 'Initial app password, written to settings on first start if none is set yet',
		schema: optional
	},
	PB_URL: {
		description: 'PocketBase base URL (default http://localhost:8090)',
		schema: optional
	},
	PB_ADMIN_EMAIL: {
		description: 'PocketBase superuser email; without it every request answers 503',
		schema: optional
	},
	PB_ADMIN_PASSWORD: {
		description: 'PocketBase superuser password; without it every request answers 503',
		schema: optional
	}
});
