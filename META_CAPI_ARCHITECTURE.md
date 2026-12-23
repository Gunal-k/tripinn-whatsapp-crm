# Tripinn Holidays — Meta Conversions API Architecture (Implemented)

This document summarizes the asynchronous, idempotent Meta Conversions API (CAPI) integration currently implemented for **Website** and **CRM (Facebook & Instagram Instant Form)** leads.

> **Scope note:** Existing WhatsApp messaging, webhook, and experimental QR functionality are preserved untouched. WhatsApp CTWA CAPI restoration was explicitly deferred; only the Website and CRM transactional outbox flows are active.

---

## 1. Key Components

| Layer | File | Purpose |
| :--- | :--- | :--- |
| DB Migration | [supabase/migrations/20261223_meta_crm_capi.sql](supabase/migrations/20261223_meta_crm_capi.sql) | Extends `leads` and `meta_conversion_logs`, creates `meta_capi_outbox`, trigger `trg_enqueue_meta_capi_outbox`, and atomic `claim_meta_capi_outbox` RPC |
| CAPI Core | [lib/services/meta-capi.ts](lib/services/meta-capi.ts) | SHA-256 hashing, payload builders (`website` & `system_generated` CRM), `Authorization: Bearer` sender, retry backoff + jitter + `Retry-After`, error classification |
| CRM Mapping & Worker | [lib/services/meta-crm-capi.ts](lib/services/meta-crm-capi.ts) | Centralized status-to-event mapping, Graph API lead retrieval (`fetchMetaLeadDetails`), placement preservation (`facebook`/`instagram`/`unknown`), `processMetaCapiOutboxBatch` |
| Website Intake | [app/api/leads/website/route.ts](app/api/leads/website/route.ts) | Public `POST /api/leads/website` with origin allowlist, rate limit, honeypot, Zod validation, deduplication, attribution capture (`fbp`, `fbc`, URL, UA, IP) |
| Lead Ads Webhook | [app/api/webhooks/meta-leads/route.ts](app/api/webhooks/meta-leads/route.ts) | `GET` challenge verify + `POST` HMAC-SHA256 verified webhook, `webhook_events` idempotency, Graph API fetch, phone/`meta_lead_id` deduplication |
| Cron Worker | [app/api/cron/meta-capi/route.ts](app/api/cron/meta-capi/route.ts) | `GET /api/cron/meta-capi` protected by timing-safe `CRON_SECRET`, claims and dispatches batches atomically |
| Qualification Guard | [app/api/admin/leads/route.ts](app/api/admin/leads/route.ts) | Blocks `update_status` from setting `QUALIFIED` unless `qualification_status === 'QUALIFIED'` |
| Proxy Allowlist | [proxy.ts](proxy.ts) | Allows `/api/leads/website`, `/api/webhooks/meta-leads`, and `/api/cron/meta-capi` through to their own route-level auth |
| Health Stats | [app/api/integrations/status/route.ts](app/api/integrations/status/route.ts) | Reports non-secret Meta env booleans and aggregate `meta_capi.outbox` counts |

---

## 2. Event Mapping & Idempotency

| Trigger | `integration_type` | `action_source` | Meta `event_name` | Stable `event_id` |
| :--- | :--- | :--- | :--- | :--- |
| Website lead `INSERT` (or first repeat website enquiry) | `website` | `website` | `Lead` | `web_<lead_id>_lead` |
| Instant Form lead `INSERT` or `meta_lead_id` newly attached | `crm` | `system_generated` | `New Lead` | `crm_<meta_lead_id>_new_lead` |
| `lead_status` → `CONTACTED` (Meta lead) | `crm` | `system_generated` | `Contacted` | `crm_<meta_lead_id>_contacted` |
| `lead_status` → `QUALIFIED` **and** `qualification_status = 'QUALIFIED'` | `crm` | `system_generated` | `Qualified` | `crm_<meta_lead_id>_qualified` |
| `lead_status` → `FOLLOW_UP` | `crm` | `system_generated` | `Follow-up` | `crm_<meta_lead_id>_follow_up` |
| `lead_status` → `PAYMENT_PENDING` | `crm` | `system_generated` | `Payment Pending` | `crm_<meta_lead_id>_payment_pending` |
| `lead_status` → `BOOKED` | `crm` | `system_generated` | `Booking Confirmed` | `crm_<meta_lead_id>_booking_confirmed` |
| `lead_status` → `COMPLETED` | `crm` | `system_generated` | `Tour Completed` | `crm_<meta_lead_id>_tour_completed` |
| `lead_status` → `LOST` | `crm` | `system_generated` | `Lost` | `crm_<meta_lead_id>_lost` |

- `BOOKED` **never** emits `Purchase`.
- `meta_lead_id`, `fbp`, and `fbc` are sent unhashed; `email` and normalized digits-only `phone` are SHA-256 hashed.
- `internal_notes` are never transmitted to Meta.
- `meta_conversion_sent` is set to `true` only after Meta returns HTTP 2xx with `events_received >= 1`.

---

## 3. Retry Policy & Error Classification

- Exponential backoff base: `30s, 60s, 120s, 240s, 480s, 960s, 1920s, 3840s` (capped at `3840s`, with `±20%` jitter).
- HTTP `429`: honors `Retry-After` header (seconds or HTTP-date, capped at 24h).
- Network error / timeout (`10s`) / HTTP `429`, `500`, `502`, `503`, `504`: `retry` up to `max_attempts` (`8`), then `dead`.
- HTTP `400` validation error / missing matching identifiers / `0 events_received`: immediately `dead` (no blind retries).
- HTTP `401` / `403` / OAuth error codes (`190`, `10`, `200`) / invalid dataset ID (`803`): logged as `[Meta CAPI Configuration Alert]` and moved to `dead`.
- Stale `processing` worker locks older than `300s` are automatically reclaimed by `claim_meta_capi_outbox` (or moved to `dead` if `attempts >= max_attempts`).

---

## 4. Scheduler Note (`vercel.json`)

[vercel.json](vercel.json) defaults to `"0 0 * * *"` (once daily) so deployments succeed on both **Vercel Hobby** and **Vercel Pro** plans.

For near-real-time delivery and fast retry turnaround (1–5 minutes):
- **Vercel Pro:** change `"schedule"` to `"*/5 * * * *"` (or `"* * * * *"`).
- **Vercel Hobby / External scheduler:** keep `vercel.json` at `"0 0 * * *"` and trigger `GET https://<domain>/api/cron/meta-capi` with header `Authorization: Bearer <CRON_SECRET>` every 1–5 minutes via Supabase `pg_cron`, GitHub Actions, or cron-job.org.

---

## 5. Dead-Letter Recovery SQL

Inspect dead-letter events (no PII/secrets):

```sql
SELECT id, lead_id, integration_type, event_name, event_id, attempts, last_error, updated_at
FROM public.meta_capi_outbox
WHERE status = 'dead'
ORDER BY updated_at DESC
LIMIT 50;
```

After fixing a configuration/payload issue, requeue a specific event:

```sql
UPDATE public.meta_capi_outbox
SET status = 'retry',
    attempts = 0,
    next_attempt_at = timezone('utc'::text, now()),
    locked_at = NULL,
    locked_by = NULL,
    last_error = NULL
WHERE id = '<outbox-uuid>'
  AND status = 'dead';
```

---

## 6. Deployment Checklist

1. Apply [20261021_initial_schema.sql](supabase/migrations/20261021_initial_schema.sql) (fresh DB), optionally [20261021_upgrade_and_sync_schema.sql](supabase/migrations/20261021_upgrade_and_sync_schema.sql), then [20261223_meta_crm_capi.sql](supabase/migrations/20261223_meta_crm_capi.sql).
2. Configure server-only env vars from [.env.example](.env.example): `META_DATASET_ID`, `META_CONVERSIONS_API_TOKEN`, `META_API_VERSION`, `META_APP_SECRET`, `META_LEAD_WEBHOOK_VERIFY_TOKEN`, `META_PAGE_ACCESS_TOKEN`, `CRON_SECRET`, `ALLOWED_WEBSITE_ORIGINS`, and (temporarily) `META_TEST_EVENT_CODE`.
3. Configure Meta Page webhook (`leadgen` field) pointing to `https://<domain>/api/webhooks/meta-leads` with `META_LEAD_WEBHOOK_VERIFY_TOKEN`.
4. Verify test events in Meta Events Manager **Test Events**.
5. Unset `META_TEST_EVENT_CODE` before live production traffic.
