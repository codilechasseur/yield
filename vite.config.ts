import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';
import { execSync } from 'child_process';

function getAppVersion(command: string): string {
	if (command === 'serve') return 'dev';
	try {
		// Strip any leading "v" from the tag — the UI adds its own prefix.
		return execSync('git describe --tags --always', { encoding: 'utf8' }).trim().replace(/^v/, '');
	} catch {
		return 'dev';
	}
}

export default defineConfig(({ command }) => ({
	define: {
		__APP_VERSION__: JSON.stringify(getAppVersion(command))
	},
	plugins: [
		tailwindcss(),
		sveltekit({
			adapter: adapter(),
			// The built-in CSRF origin check can't exempt a single path, and the OAuth
			// token endpoint must accept form posts from servers with no Origin header.
			// hooks.server.ts runs the same check itself, with that one exemption
			// (see isForbiddenCrossSiteForm in src/lib/security.server.ts).
			csrf: { trustedOrigins: ['*'] },
			// SvelteKit adds nonces/hashes for its own inline scripts; the theme boot
			// script in app.html carries %sveltekit.nonce%. Styles stay 'unsafe-inline'
			// because components use style attributes and admins can add custom CSS.
			csp: {
				mode: 'auto',
				directives: {
					'default-src': ['self'],
					'script-src': ['self'],
					'style-src': ['self', 'unsafe-inline', 'https://fonts.googleapis.com'],
					'font-src': ['self', 'data:', 'https://fonts.gstatic.com'],
					'img-src': ['self', 'data:', 'blob:'],
					'connect-src': ['self'],
					'object-src': ['none'],
					'base-uri': ['self'],
					'form-action': ['self'],
					'frame-ancestors': ['none']
				}
			}
		})
	],
	test: {
		include: ['src/**/*.{test,spec}.{js,ts}'],
		globals: true,
		environment: 'node',
		coverage: {
			provider: 'v8',
			reporter: ['text', 'lcov'],
			include: ['src/lib/**']
		}
	}
}));
