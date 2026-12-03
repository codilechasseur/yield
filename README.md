# Yield

[![CI](https://github.com/codilechasseur/yield/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/codilechasseur/yield/actions/workflows/ci.yml)
[![Publish](https://github.com/codilechasseur/yield/actions/workflows/publish.yml/badge.svg)](https://github.com/codilechasseur/yield/actions/workflows/publish.yml)
[![Latest Release](https://img.shields.io/github/v/release/codilechasseur/yield?label=version)](https://github.com/codilechasseur/yield/releases/latest)

A clean, self-hosted invoicing app for freelancers and small agencies. No subscriptions, no third-party servers — fully yours.

---

## Features

- **Clients** — manage clients with contact info, address, and preferred currency
- **Invoices** — line-item invoices with tax, notes, and status tracking (draft → sent → paid)
- **PDF export** — server-rendered A4 PDFs via Puppeteer
- **Email** — send invoices directly from the app via your own SMTP server
- **Reports** — revenue and outstanding balance summaries
- **Branding** — custom logo, colour theme, and payment info on every invoice
- **Password protection** — optional single-user login, configurable via Settings
- **AI assistants** — connect Claude (or any MCP client) to ask what's overdue, create invoices or record payments from a chat
- **Self-contained** — everything runs in Docker, zero external dependencies

---

## Stack

| Layer | Technology |
|---|---|
| Frontend / SSR | [SvelteKit 2](https://kit.svelte.dev) + Svelte 5 (runes) |
| Styling | [Tailwind CSS v4](https://tailwindcss.com) |
| Database | [PocketBase v0.36.4](https://pocketbase.io) (SQLite) |
| PDF | [Puppeteer](https://pptr.dev) (server-side, system Chromium) |
| Reverse proxy | Bring your own (Nginx Proxy Manager, Traefik, Caddy, etc.) |
| Runtime | Node.js 22, Docker Compose |

---

## Deployment

> The schema is applied automatically on first boot — no setup scripts required.

### Prerequisites

- A server or NAS running Docker + Docker Compose v2
- A reverse proxy (Nginx Proxy Manager, Traefik, Caddy, etc.) already running and able to reach the app's port

### 1. Clone and configure

```bash
git clone https://github.com/YOUR_USERNAME/yield.git
cd yield
cp .env.example .env
```

Open `.env` and fill in the values:

```env
ORIGIN=https://yourdomain.com
PB_ADMIN_EMAIL=admin@example.com
PB_ADMIN_PASSWORD=a-long-random-password
APP_PASSWORD=your-login-password
ADDRESS_HEADER=X-Forwarded-For
XFF_DEPTH=1
```

- `ORIGIN` must match the public URL your reverse proxy serves (SvelteKit uses it for CSRF protection).
- `PB_ADMIN_EMAIL` / `PB_ADMIN_PASSWORD` create the PocketBase superuser on first boot, **and the app signs in with them on every request** — all collections are superuser-only.
- `APP_PASSWORD` is the Yield login password, written to the database on first boot. Set it before the first start so nobody else can claim the instance through the setup page.
- `ADDRESS_HEADER` / `XFF_DEPTH` tell the app where your reverse proxy puts the client IP, so failed logins are rate-limited per visitor. Remove both if the app is not behind a proxy.

### 2. Start

```bash
docker compose up -d --build
```

On first boot, Yield automatically:
1. Starts PocketBase
2. Creates the admin superuser using the credentials in your `.env`
3. Imports the full database schema (clients, invoices, settings, taxes, etc.)

### 3. Access

| Address | Service |
|---|---|
| Via your reverse proxy | Yield app |

PocketBase is only reachable inside the Docker network. To use its admin UI, publish port 8090 bound to loopback (`127.0.0.1:8090:8090`) and use an SSH tunnel — don't expose it publicly.

### Updating

```bash
git pull
docker compose up -d --build
```

Data lives in the `pb_data` Docker volume and is never touched by a rebuild.

> **Upgrading from a version with public PocketBase rules:** the app container now needs `PB_ADMIN_EMAIL` and `PB_ADMIN_PASSWORD` (see `docker-compose.yml`). A migration locks every collection to superusers on the next PocketBase start; until the app has the credentials it will answer `503`.

### Backups

```bash
docker run --rm \
  -v yield_pb_data:/data \
  -v $(pwd):/backup \
  alpine tar czf /backup/pb_data_$(date +%Y%m%d).tar.gz -C /data .
```

Restore by extracting this archive into the volume before starting the stack.

---

## First-run configuration

Open the app and go to **Settings** to:

- Upload your logo and set your business name + address
- Configure your default tax rate and currency
- Set up SMTP to send invoices by email
- Change the login password under **Settings → System** (requires the current password; signs out other devices and disconnects AI assistants)

---

## AI assistants (MCP)

Yield has a built-in [Model Context Protocol](https://modelcontextprotocol.io) server at `/mcp`, so an AI assistant can work with your invoices from a chat: *"What's overdue?"*, *"Create an invoice for Acme for 12 hours of design work"*, *"Record a $500 payment on INV-42"*, *"Email it to their AP contact"*.

**Connect**

- **Claude (web, desktop, mobile):** Settings → Connectors → *Add custom connector*, paste `https://your-yield-domain/mcp`, then click *Connect*.
- **Claude Code:** `claude mcp add --transport http yield https://your-yield-domain/mcp`, then run `/mcp` to sign in.
- Other clients: any MCP client that supports Streamable HTTP with OAuth.

Connecting opens a Yield page where you sign in with your app password and approve the app. Check that the **Sends you back to** address is the app you started from: any app can pick its own name. Access is read-only unless you tick **Allow changes**. Over this connection, invoices can only be emailed to addresses on file for the client (its email or its contacts'), so add a new recipient as a contact in Yield first. The exact URL, with a copy button, is under **Settings → System → AI assistants**, which also lists connected apps and lets you disconnect them.

**What it can do**

| Read (always) | Change (if allowed) |
| --- | --- |
| Business overview: outstanding, overdue, drafts, paid this year | Create clients |
| Search invoices (overdue, unpaid, by client, text, dates) | Create draft invoices (defaults: today, net 30, your tax rate and notes, the client's hourly rate) |
| Invoice details: items, totals, balance, contacts, activity | Edit invoices and line items |
| Search clients; client details with balances | Mark sent / written off; record payments |
| | Email an invoice PDF to the client or its contacts |
| | Delete draft invoices |

New invoices are always created as drafts; nothing is emailed unless the assistant calls the send tool (Claude asks you to confirm first). Estimates and expenses aren't exposed yet.

**Requirements and security**

- Claude on the web connects from Anthropic's servers, so Yield must be reachable over **HTTPS from the internet** (for example behind a reverse proxy, or a tunnel such as Cloudflare Tunnel or Tailscale Funnel). Claude Code and other local clients only need to reach it from your machine.
- Set `ORIGIN` to your public URL (see `.env.example`) so links and OAuth metadata use the right address.
- Access uses OAuth 2.1 with PKCE. Tokens are random strings stored only as SHA-256 hashes; access tokens last an hour and refresh tokens rotate on every use. Changing the app password disconnects every assistant.

---

## Development

### Setup

```bash
# Download PocketBase for your OS from https://pocketbase.io/docs/
./pocketbase serve --http="0.0.0.0:8090"

# Bootstrap the schema (only needed once)
PB_URL=http://localhost:8090 \
PB_ADMIN_EMAIL=admin@example.com \
PB_ADMIN_PASSWORD=your-password \
node pb_setup.js

# Install and run
cp .env.example .env
npm install --legacy-peer-deps
npm run dev
```

App runs at http://localhost:5173 · PocketBase admin at http://localhost:8090/_/

---

## Harvest Migration

You can import Harvest data either through the UI or from the command line.

### Via the UI (recommended)

Once the app is running, go to **Settings → Data Import** and upload your Harvest invoice report CSV. Clients, invoices, and line items are created automatically. The import is idempotent — existing records are skipped.

If no data exists yet, the dashboard will show a banner linking directly to the import section.

### Via the command line

```bash
PB_URL=http://localhost:8090 \
PB_ADMIN_EMAIL=admin@example.com \
PB_ADMIN_PASSWORD=your-password \
node migrate.js path/to/harvest_export.csv
```

---

## Project Structure

```
src/
├── lib/
│   ├── components/Nav.svelte     # Sidebar navigation
│   ├── invoices.server.ts        # Invoice operations shared by forms and MCP tools
│   ├── mcp.server.ts             # MCP server: the tools AI assistants use
│   ├── oauth.server.ts           # OAuth 2.1 authorization server for MCP clients
│   ├── pocketbase.ts             # Shared utilities (formatting, calc helpers)
│   └── types.ts                  # TypeScript interfaces
└── routes/
    ├── +page.svelte              # Dashboard (stats, recent invoices)
    ├── clients/                  # Client list, create, detail, edit
    ├── invoices/                 # Invoice list, builder, detail, editor
    ├── reports/                  # Revenue reports
    ├── settings/                 # Branding, SMTP, tax, password
    ├── taxes/                    # Tax rate management
    ├── login/                    # Password-protection login
    ├── mcp/                      # MCP endpoint (Streamable HTTP, OAuth bearer tokens)
    ├── oauth/                    # OAuth register/token endpoints and consent page
    ├── .well-known/              # OAuth discovery metadata
    └── api/invoice/[id]/pdf/     # Puppeteer PDF endpoint

pb_schema.json          # PocketBase collection definitions
pb_setup.js             # Schema bootstrap script (dev / CI)
migrate.js              # Harvest CSV importer
entrypoint.sh           # PocketBase first-boot auto-init script
Dockerfile              # SvelteKit app (multi-stage, includes Chromium)
Dockerfile.pocketbase   # PocketBase (auto-initialises on first boot)
docker-compose.yml
```

---

## License

[AGPL-3.0](LICENSE)
