# Tripinn Holidays — WhatsApp & Telecalling CRM

Custom web-based CRM built for **Tripinn Holidays** with **Next.js 16** (App Router & Turbopack), **Supabase PostgreSQL**, official **Meta WhatsApp Business Cloud API**, asynchronous **Meta Conversions API (CAPI)** (Website & CRM Instant Form outbox), and an optional isolated **Baileys WhatsApp QR** companion service.

For day-to-day staff usage instructions, see [docs/CRM_USER_MANUAL.md](docs/CRM_USER_MANUAL.md). For the Meta Conversions API outbox design, retry policy, and recovery SQL, see [META_CAPI_ARCHITECTURE.md](META_CAPI_ARCHITECTURE.md).

---

## 1. Tech Stack & Architecture

- **Frontend & API Routes:** Next.js `16.4.2`, React `19.3.0`, TypeScript `5`, Tailwind CSS `v4`, Turbopack.
- **Database & Auth:** Supabase PostgreSQL (`@supabase/ssr`, `@supabase/supabase-js`) with Row Level Security (RLS) and server-side staff/role checks (`admin` / `sales`).
- **WhatsApp Cloud API:** Official Meta Graph API messaging (`lib/services/whatsapp.ts`, `/api/whatsapp/send`, `/api/webhook/whatsapp`) with timing-safe HMAC-SHA256 verification (`x-hub-signature-256`), inbound Click-to-WhatsApp attribution capture (`ctwa_clid`, campaign/ad IDs), and `webhook_events` deduplication.
- **Meta Conversions API (Website & CRM Outbox):** Transactional PostgreSQL outbox (`meta_capi_outbox`), trigger-driven event generation, atomic `FOR UPDATE SKIP LOCKED` worker (`GET /api/cron/meta-capi`), Website enquiry API (`POST /api/leads/website`), and HMAC-verified Facebook/Instagram Lead Ads webhook (`GET/POST /api/webhooks/meta-leads`). *(WhatsApp CTWA CAPI restoration is currently deferred.)*
- **Telecalling & Exports:** Call outcome logging (`Connected`, `Callback Requested`, `Ringing`, `Busy`, `Not Interested`), explicit lead qualification workflow, follow-up scheduling, and Excel calling sheet exports (`.xlsx` via `xlsx`).
- **Analytics:** Privacy-first page view tracking via `@vercel/analytics` plus `/api/analytics/track` and `/api/analytics/live`.
- **Experimental WhatsApp QR Daemon (Optional):** Isolated Express + Baileys service in `services/whatsapp-qr/` communicating over a pre-shared Bearer secret (`WHATSAPP_QR_SERVICE_SECRET` / `SERVICE_SECRET`).

---

## 2. Project Structure

```text
app/
  page.tsx                        # Main CRM dashboard
  login/page.tsx                  # Staff login page
  analytics/page.tsx              # Website & conversion analytics
  settings/page.tsx               # Integration status & diagnostics
  whatsapp-qr/page.tsx            # Experimental QR pairing UI
  auth/                           # OAuth/magic callback & password reset
  api/
    admin/leads/route.ts          # Lead CRUD, status (qualification-guarded), call outcomes
    admin/staff/route.ts          # Staff management (Admin only)
    auth/quick-login/route.ts     # Quick login endpoint
    analytics/                    # /live and /track endpoints
    cron/meta-capi/route.ts       # Authenticated Meta CAPI outbox worker
    integrations/status/route.ts  # Live health diagnostics + outbox counts (Admin auth)
    leads/website/route.ts        # Public website enquiry API (validated, rate-limited)
    webhook/whatsapp/route.ts     # Meta WhatsApp webhook (GET verify, POST events)
    webhooks/meta-leads/route.ts  # Meta Lead Ads webhook (HMAC-SHA256 + Graph API fetch)
    whatsapp/send/route.ts        # Outbound Cloud API message endpoint
    experimental/whatsapp-qr/     # Proxy routes to the Baileys daemon (connect/disconnect/status/send/messages)
components/                       # Dashboard, leads, messages, follow-ups, telecaller, staff, analytics, settings
docs/CRM_USER_MANUAL.md           # End-user guide for staff & admins
META_CAPI_ARCHITECTURE.md         # Meta CAPI outbox, retries, scheduling & dead-letter recovery
lib/
  services/                       # leads, staff, whatsapp, meta-capi, meta-crm-capi
  supabase/                       # browser client, server client, admin client, auth helper
  data/                           # mock leads & staff (used in tests / unconfigured fallback mode)
  types/crm.ts                    # Core TypeScript types
  utils/                          # phone normalization, Excel export, SweetAlert2 helpers
  validations/                    # Zod schemas for leads & staff
services/whatsapp-qr/             # Isolated experimental Baileys service (separate package.json)
supabase/migrations/              # SQL schema migrations and preflight checks
proxy.ts                          # Next.js request proxy
```

---

## 3. Prerequisites

- **Node.js** `20+` (verified with `v24.20.0`) and **npm**.
- A **Supabase** project (for persistent auth, leads, messages, logs, and RLS).
  - Without Supabase environment variables configured, the CRM automatically falls back to in-memory mock data in `lib/data/` for local exploration and tests.
- *(Optional)* **Meta for Developers** app credentials for WhatsApp Business Cloud API.

---

## 4. How to Run Locally

### Step 1: Install dependencies

```bash
npm ci
```
*(Or `npm install` if adding/updating packages.)*

### Step 2: Configure environment variables

Copy `.env.example` to `.env.local` and fill in your real values (never commit `.env.local`):

```bash
# macOS / Linux
cp .env.example .env.local

# Windows PowerShell
Copy-Item .env.example .env.local
```

> **Tip:** If you are running without Supabase yet, leave Supabase variables **unset** rather than keeping placeholder URLs like `https://your-project-id.supabase.co` in `.env.local`.

See [Section 6: Environment Variables](#6-environment-variables) for every key.

### Step 3: Apply Supabase database migrations

Open **Supabase Dashboard → SQL Editor** and run the scripts in `supabase/migrations/`:

1. For a **fresh database:** run [supabase/migrations/20261021_initial_schema.sql](supabase/migrations/20261021_initial_schema.sql).
2. For an **existing database or full sync upgrade:** run [supabase/migrations/20261021_upgrade_and_sync_schema.sql](supabase/migrations/20261021_upgrade_and_sync_schema.sql) (reconciles columns without dropping rows and configures `lead_activities`, `webhook_events`, `profiles`, `integration_settings`, and RLS policies).
3. For **Meta Conversions API (Website & CRM outbox):** run [supabase/migrations/20261223_meta_crm_capi.sql](supabase/migrations/20261223_meta_crm_capi.sql).
4. *(Optional, for Experimental WhatsApp QR)*: run [supabase/migrations/20261028_experimental_whatsapp_qr.sql](supabase/migrations/20261028_experimental_whatsapp_qr.sql).
5. *(Optional verification)*: run [supabase/migrations/preflight_checks.sql](supabase/migrations/preflight_checks.sql) to confirm expected tables and columns exist.

### Step 4: Start the Next.js development server

```bash
npm run dev
```

Open `http://localhost:3000`.

### Other Root Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Starts Next.js dev server with Turbopack (`http://localhost:3000`) |
| `npm run build` | Builds the production bundle |
| `npm run start` | Serves the production build |
| `npm run lint` | Runs ESLint (`eslint-config-next`) |
| `npm run qr:service` | Launches `services/whatsapp-qr/src/server.ts` from root (see note in Section 5) |

---

## 5. Running the Experimental WhatsApp QR Service (Optional)

The Baileys QR daemon has its own `package.json` and `.env.example` under `services/whatsapp-qr/`. Running it from inside `services/whatsapp-qr/` ensures it resolves its own dependencies and stores pairing files in the git-ignored `services/whatsapp-qr/sessions/` directory.

```bash
cd services/whatsapp-qr
npm ci
cp .env.example .env    # PowerShell: Copy-Item .env.example .env
```

Set matching secrets between the two services:
- In root `.env.local`: `WHATSAPP_QR_SERVICE_URL=http://127.0.0.1:3001` and `WHATSAPP_QR_SERVICE_SECRET=<random-secret>`
- In `services/whatsapp-qr/.env`: `SERVICE_SECRET=<same-random-secret>`, plus `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` if syncing experimental tables.

Then start the daemon:

```bash
npm run dev      # watch mode (tsx watch src/server.ts)
# or
npm start        # single run (tsx src/server.ts)
# or
npm run build    # TypeScript check/compile (tsc)
```

> **Security note:** Never commit WhatsApp session folders (`creds.json`, pre-keys, sender-keys). `.gitignore` ignores `/services/whatsapp-qr/sessions/`; avoid storing session files in the repo root `sessions/` directory.

---

## 6. Environment Variables

Configure these in `.env.local` for local development and in your hosting dashboard (e.g., **Vercel → Project Settings → Environment Variables**) for production.

### Core & Supabase (Root `.env.local`)

| Variable | Required | Scope | Description |
| :--- | :---: | :---: | :--- |
| `NEXT_PUBLIC_APP_URL` | Yes | Browser & Server | App URL (e.g. `http://localhost:3000` or your deployed URL) |
| `NEXT_PUBLIC_SUPABASE_URL` | For DB | Browser & Server | Supabase project URL (`https://<project-id>.supabase.co`) |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | For DB | Browser & Server | Supabase anonymous/publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | For DB | Server ONLY | Supabase `service_role` secret key (Dashboard → Project Settings → API) |

### WhatsApp Business Cloud API (Root `.env.local`)

| Variable | Required | Scope | Description |
| :--- | :---: | :---: | :--- |
| `WHATSAPP_ACCESS_TOKEN` | For WA | Server ONLY | Meta System User access token with `whatsapp_business_messaging` |
| `WHATSAPP_PHONE_NUMBER_ID` | For WA | Server ONLY | Phone Number ID from Meta App Dashboard |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | For WA | Server ONLY | WhatsApp Business Account (WABA) ID |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | For Webhook | Server ONLY | Secret verify token matching Meta Webhook settings |
| `WHATSAPP_APP_SECRET` | For Webhook | Server ONLY | Meta App Secret used for `x-hub-signature-256` HMAC validation |
| `WHATSAPP_API_VERSION` | Optional | Server ONLY | Meta Graph API version for WhatsApp Cloud API (default: `v21.0`) |

### Meta Conversions API — Website & CRM Outbox (Root `.env.local`)

| Variable | Required | Scope | Description |
| :--- | :---: | :---: | :--- |
| `META_DATASET_ID` | For CAPI | Server ONLY | Meta Pixel / Dataset ID |
| `META_CONVERSIONS_API_TOKEN` | For CAPI | Server ONLY | Meta System User access token |
| `META_API_VERSION` | Optional | Server ONLY | Graph API version (default: `v27.0`) |
| `META_APP_SECRET` | For Lead Ads | Server ONLY | App Secret for `x-hub-signature-256` verification on `/api/webhooks/meta-leads` |
| `META_LEAD_WEBHOOK_VERIFY_TOKEN` | For Lead Ads | Server ONLY | Verify token for `GET /api/webhooks/meta-leads` |
| `META_PAGE_ACCESS_TOKEN` | For Lead Ads | Server ONLY | Page token used to fetch Instant Form submissions from Graph API |
| `META_TEST_EVENT_CODE` | Optional | Server ONLY | Meta Events Manager Test Event code (unset in production) |
| `CRON_SECRET` | For Worker | Server ONLY | Bearer secret for `GET /api/cron/meta-capi` |
| `ALLOWED_WEBSITE_ORIGINS` | Optional | Server ONLY | Comma-separated origin allowlist for `POST /api/leads/website` CORS |

### Experimental WhatsApp QR Service

| Variable | File | Description |
| :--- | :--- | :--- |
| `WHATSAPP_QR_SERVICE_URL` | Root `.env.local` | Internal URL of the Baileys daemon (default: `http://127.0.0.1:3001`) |
| `WHATSAPP_QR_SERVICE_SECRET` | Root `.env.local` | Pre-shared Bearer token matching `SERVICE_SECRET` below |
| `PORT` / `HOST` | `services/whatsapp-qr/.env` | Daemon listen address (defaults: `3001` / `127.0.0.1`) |
| `SERVICE_SECRET` | `services/whatsapp-qr/.env` | Pre-shared Bearer token required on non-`/health` routes |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | `services/whatsapp-qr/.env` | Optional Supabase sync for experimental QR tables |
| `SESSIONS_DIR` | `services/whatsapp-qr/.env` | Session directory (default: `./sessions`) |

---

## 7. Meta WhatsApp Webhook Setup

1. In **Meta for Developers**, open your app → **WhatsApp** → **Configuration**.
2. Set **Callback URL** to `https://<your-domain>/api/webhook/whatsapp` and **Verify Token** to `WHATSAPP_WEBHOOK_VERIFY_TOKEN`.
3. Click **Verify and Save** (`GET` challenge verification).
4. Under **Webhook Fields**, subscribe to `messages` and `message_status`.

---

## 8. Verification

### Check Live Integration Health

Open `/settings` in the CRM UI, or query `GET /api/integrations/status` (requires an authenticated `admin` session when Supabase is configured). It reports Supabase table health, WhatsApp Cloud API phone status, and webhook security config.
  
### Type Check & Lint

```bash
npx tsc --noEmit
npm run lint
```
