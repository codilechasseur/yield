# Yield — Agent Instructions

## Project overview
Yield is a self-hosted invoicing app built with **SvelteKit 3** (Node adapter; config lives in the `sveltekit()` options in `vite.config.ts`, there is no `svelte.config.js`; `#lib` is a `package.json` subpath import, so `#lib` imports need explicit extensions), **PocketBase** as the database/backend, and **Tailwind CSS v4** for styling. All data access is server-side only (`+page.server.ts` / `+server.ts`).

## Testing — always write tests for new code

### Unit tests (Vitest)
- **Location:** `src/lib/__tests__/`
- **Run:** `npm run test:unit`
- **Framework:** Vitest with Node environment and globals enabled

Write unit tests whenever you:
- Add or modify any function in `src/lib/`
- Add new pure logic anywhere (formatters, calculators, validators, helpers)

Rules:
- One `*.test.ts` file per source file, named to match (e.g. `auth.server.ts` → `auth.server.test.ts`)
- Cover the happy path, edge cases (zero, empty, null/undefined), and error paths
- Use `vi.spyOn(Date, 'now')` + `vi.restoreAllMocks()` for time-dependent logic — never use `setTimeout`
- Do not mock the module under test; test real implementations

### E2E tests (Playwright)
- **Location:** `tests/e2e/`
- **Run:** `npm run test:e2e` (requires a running PocketBase + built app — see CI workflow)
- **Framework:** Playwright, Chromium only

Write E2E tests whenever you:
- Add a new route or page
- Add a new form action (create, edit, delete flows)
- Add a new API endpoint

Rules:
- Prefer `getByRole` and `getByLabel` selectors over CSS classes or test-ids
- Each `describe` block should cover one route or feature
- Tests must work against a clean (empty) database — do not assume pre-existing records unless the test creates them

### CI
The GitHub Actions workflow (`.github/workflows/ci.yml`) runs on every push to `dev` and every PR, with no path filter:
1. `svelte-check` — type errors fail the build
2. Vitest unit tests with coverage
3. `vite build`
4. Playwright E2E tests against a live PocketBase instance (schema from `pb_schema.json` first, then `pb_migrations/`)

**Work is not complete until all of these pass in CI.** The "dev: CI must pass" ruleset requires both CI jobs before a PR can merge into `dev`; the repo admin's direct pushes bypass it, so check the run after pushing. A release should only be cut from a commit whose CI run is green.

### Dependency updates (Dependabot)
- `.github/dependabot.yml` groups patch/minor updates into one PR per ecosystem a week (npm, Actions, Docker) and npm security fixes into one PR.
- `.github/workflows/dependabot-auto-merge.yml` turns on auto-merge for patch/minor npm and Actions PRs, so they merge once CI is green. Majors (one PR per package) and Docker base-image updates wait for a human.
- A red Dependabot PR means CI caught a real break. Fix the cause on `dev`, then comment `@dependabot rebase` on the PR so CI runs again. Closing a PR tells Dependabot to skip that version.

## Accessibility (a11y)

- Use semantic HTML elements (`<button>`, `<nav>`, `<main>`, `<section>`, `<header>`, etc.) rather than generic `<div>`/`<span>` elements with click handlers
- Every `<img>` must have a meaningful `alt` attribute; decorative images use `alt=""`
- All form inputs must have an associated `<label>` (via `for`/`id` or wrapping)
- Interactive elements must be keyboard-navigable and focusable; never remove `:focus` styles without a visible replacement
- Use ARIA attributes (`aria-label`, `aria-describedby`, `role`, etc.) only when semantic HTML alone is insufficient
- Colour contrast must meet WCAG AA (4.5:1 for normal text, 3:1 for large text)
- Avoid conveying information through colour alone — pair colour with text or icons

## Code conventions
- All PocketBase calls are server-side only — never import `pocketbase` in client-side code or `.svelte` script blocks
- Use `#lib/types.ts` for shared TypeScript interfaces; never inline ad-hoc types for domain objects
- Prefer `fail()` from `@sveltejs/kit` for form validation errors; use `redirect()` for post-action navigation
- Environment variables are declared in `src/env.ts` (`defineEnvVars`) and read from `$app/env/private` — never hardcode URLs or secrets. A new variable must be added there first; declare it optional (`schema`) unless the app genuinely can't start without it. The deprecated `$env/*` modules only expose variables declared there
- Server-only modules must use the `.server.ts` suffix (e.g. `auth.server.ts`, `mail.server.ts`)

## PocketBase patterns

### Instantiation
Every collection is superuser-only (API rules are `null`). Get a client with `getPb()` from `#lib/pb.server.ts` — it returns a fresh instance per call, authenticated with a cached superuser token from `PB_ADMIN_EMAIL` / `PB_ADMIN_PASSWORD`. Never construct `new PocketBase(...)` directly:
```ts
const pb = await getPb();
```
Use `pbUrl()` from the same module when you need the raw base URL (e.g. `buildLogoUrl`). New collections must keep `null` rules — in both `pb_schema.json` and any migration, since the Docker entrypoint re-imports the schema on every boot.

### Filters
Never interpolate values into filter strings. Use `pb.filter('invoice = {:id}', { id })`.

### Reading settings
Always use `getSmtpSettings(pb)` from `#lib/mail.server.ts` to read the `settings` collection — never query it directly. It returns `SmtpSettings | null`.

### Settings upsert pattern
The `settings` collection has at most one record. Always upsert:
```ts
const existing = await getSmtpSettings(pb);
if (existing?.id) {
    await pb.collection('settings').update(existing.id, { ... });
} else {
    await pb.collection('settings').create({ ... });
}
```

### Password cache invalidation
After writing a new `app_password_hash` to settings, always call `invalidatePasswordCache()` from `#lib/auth.server.ts`. To make an auth decision from the stored hash, use `readPasswordHash(pb)` — it throws when PocketBase can't be read (fail closed), whereas `getSmtpSettings` returns `null`.

### Graceful degradation
`load` functions should catch PocketBase errors and return empty arrays/nulls rather than throwing, so the page renders even if the DB is temporarily unavailable:
```ts
const clients = await pb.collection('clients').getFullList().catch(() => [] as Client[]);
```

### Pagination
Use `pb.collection(...).getList(page, PER_PAGE, { sort, filter })` (not `getFullList`) for any list that could grow unbounded. `PER_PAGE = 20` is the app-wide default.

## Route / auth patterns

- Authentication is enforced globally in `src/hooks.server.ts` — do **not** add per-route auth checks
- `/setup` is only served while no password exists; `/login` only once one does. Redirect targets from user input go through `safeRedirectPath()`
- Render user-entered HTML only via `renderRichText` / `renderMultilineText` from `#lib/rich-text.ts`, and escape everything else interpolated into PDF/email HTML
- Generate PDFs with `htmlToPdf()` from `#lib/pdf.server.ts` (JS disabled, network allowlisted) — pass any extra URL the document needs (e.g. the logo) in `allowedUrls`
- `locals.authEnabled` (boolean) is set by the hook and available to all layouts and pages
- The PDF endpoint lives at `src/routes/api/invoice/[id]/pdf/+server.ts`; PDF rendering itself is shared via `htmlToPdf()`
- `SmtpSettings` type is defined in `#lib/mail.server.ts`, not in `#lib/types.ts` — this is intentional because it is server-only
- **CSRF:** SvelteKit's built-in origin check is off (`csrf.trustedOrigins: ['*']` in the `sveltekit()` options in `vite.config.ts`) because it can't exempt one path. `hooks.server.ts` applies the same rule via `isForbiddenCrossSiteForm()` from `#lib/security.server.ts`. Only add a path to `CROSS_SITE_FORM_PATHS` if it authenticates without cookies (today: `/oauth/token`)
- **JSON endpoints** that act on the cookie session must return 415 unless `isJsonRequest(request)`: `request.json()` parses any body, and a body with no Content-Type escapes both CSRF checks
- **Settings in page data:** pass settings through `settingsForBrowser()` from `#lib/mail.server.ts` before returning them from a `load`. It drops `smtp_pass`, `harvest_token` and `app_password_hash` and adds `has_*` flags. Secret inputs start blank, and a blank submit keeps the stored value
- **Uploaded files served from Yield's origin** (logo, favicon) use `uploadedImageHeaders()`: SVG can carry script, so they need the sandbox CSP that PocketBase would have sent
- **`handleError`** (in `hooks.server.ts`) receives every error in SvelteKit 3, expected 404s included. It logs only `kind === 'unknown'` errors to the debug ring buffer and returns nothing, so expected errors keep their message and crashes show a generic 500
- **Rate limits** key on `rateLimitKey(getClientAddress)` from `#lib/security.server.ts` (IPv6 grouped by /64; `'unknown'` when the proxy header is missing)

## MCP server and OAuth (AI assistants)

- `/mcp` is a Streamable HTTP MCP endpoint (`@modelcontextprotocol/server` v2, stateless). Clients authenticate with OAuth bearer tokens issued by Yield's own authorization server in `#lib/oauth.server.ts`
- `/mcp`, `/oauth/token` and `/oauth/register` skip the cookie login (`usesTokenAuth` in `hooks.server.ts`) and check their own credentials. The consent page `/oauth/authorize` deliberately stays behind the login
- Tokens, codes and client secrets are stored only as SHA-256 hashes (`hashSecret`). Never store or log the raw values
- Scopes: `yield:read` (always granted) and `yield:write` (if "Allow changes" was ticked). `createYieldMcpServer()` in `#lib/mcp.server.ts` registers write tools only for `yield:write`. Add new write tools after the `if (!canWrite) return server;` line, never before it
- Wrap tool bodies in `run()`. Throw `InvoiceOpError` for messages the assistant should see. PocketBase validation errors pass through `pbErrorMessage`, and anything else is logged via `pushServerError` and reported generically
- Invoice business rules (create/edit/payment/status/email/delete) live in `#lib/invoices.server.ts` and are shared by the form actions and the MCP tools. Change the rule there, not in a route or a tool
- Invoices must have a subject: the new/edit forms and MCP tools require one, and `emailInvoice` refuses to send without one (quick-added, converted and older drafts can still lack it)
- Look-ups by name or number and read models for tools live in `#lib/mcp-data.server.ts`
- The consent page's form redirects to the connecting app (`redirect(303, uri, { external: true })`: SvelteKit 3 blocks external redirects without it, and every other redirect in the app must stay internal), which CSP `form-action 'self'` would block. Its `load` sets `locals.formActionSource`, and the hook adds that source to the response's CSP. The form must stay a plain (non-`use:enhance`) POST
- `oauth_clients` and `oauth_grants` are defined in both `pb_schema.json` and `pb_migrations/1792300000_create_oauth_collections.js`
- The consent page never redirects from `load`, not even to report an error: anyone can register a client, so that would be an open redirect. Errors offer a "Return to" button that posts to the action
- Client names are self-chosen and cleaned with `cleanClientName()`. The consent page leads with the redirect host and flags anything `isRecognisedRedirectUri()` doesn't know. "Allow changes" starts unticked
- Don't pass `requiredScopes` to `requireBearerAuth` on `/mcp`: it goes into the 401 challenge, and MCP clients request exactly that scope, so they'd never get write access
- `send_invoice` only emails addresses on file for the client (`emailsOnFile`), so a prompt-injected assistant can't send data elsewhere

### Testing multi-collection server logic
`src/lib/__tests__/fake-pb.ts` is an in-memory PocketBase stand-in. It evaluates real filter strings (built with the SDK's `pb.filter`), sorts, paginates, expands relations and back-relations (`x_via_y`), enforces unique fields and throws 404s. Use it instead of hand-rolled mocks when code touches several collections. Use `fake.fail('collection', 'method')` for error paths, and register new relation/unique fields in its `RELATIONS`/`UNIQUE` maps.
