-- ==============================================================================
-- TRIPINN HOLIDAYS CRM - META CONVERSIONS API (WEBSITE & CRM) OUTBOX MIGRATION
-- Migration: 20261223_meta_crm_capi.sql
-- Scope: Website leads + Facebook/Instagram Instant Form CRM leads via
--        transactional outbox, PostgreSQL trigger, atomic FOR UPDATE SKIP LOCKED
--        claim RPC, and extended delivery logs.
-- Compatibility: Works on both 20261021_initial_schema.sql (enums) and
--                20261021_upgrade_and_sync_schema.sql (TEXT columns).
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ==============================================================================
-- 1. EXTEND public.leads WITH META WEBSITE & INSTANT FORM ATTRIBUTION
-- ==============================================================================
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS meta_lead_id TEXT;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS meta_lead_created_at TIMESTAMPTZ;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS meta_page_id TEXT;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS meta_form_id TEXT;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS meta_platform TEXT;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS fbp TEXT;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS fbc TEXT;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS event_source_url TEXT;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS client_user_agent TEXT;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS client_ip_address TEXT;

-- Ensure meta_platform only accepts expected values when provided
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'leads_meta_platform_check'
          AND conrelid = 'public.leads'::regclass
    ) THEN
        ALTER TABLE public.leads
            ADD CONSTRAINT leads_meta_platform_check
            CHECK (meta_platform IS NULL OR meta_platform IN ('facebook', 'instagram', 'unknown'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_meta_lead_id_unique
    ON public.leads (meta_lead_id)
    WHERE meta_lead_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_leads_meta_platform
    ON public.leads (meta_platform)
    WHERE meta_platform IS NOT NULL;

-- ==============================================================================
-- 2. TRANSACTIONAL OUTBOX TABLE: public.meta_capi_outbox
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.meta_capi_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    lead_id UUID NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    integration_type TEXT NOT NULL CHECK (integration_type IN ('website', 'crm')),
    event_name TEXT NOT NULL,
    event_time BIGINT NOT NULL,
    event_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'retry', 'sent', 'dead')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    locked_at TIMESTAMPTZ,
    locked_by TEXT,
    delivered_at TIMESTAMPTZ,
    response_body JSONB,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_meta_capi_outbox_claimable
    ON public.meta_capi_outbox (status, next_attempt_at, created_at)
    WHERE status IN ('pending', 'retry');

CREATE INDEX IF NOT EXISTS idx_meta_capi_outbox_locked
    ON public.meta_capi_outbox (locked_at)
    WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_meta_capi_outbox_lead_id
    ON public.meta_capi_outbox (lead_id);

CREATE INDEX IF NOT EXISTS idx_meta_capi_outbox_dead
    ON public.meta_capi_outbox (created_at DESC)
    WHERE status = 'dead';

-- Keep updated_at current (reuses handle_updated_at if present)
CREATE OR REPLACE FUNCTION public.handle_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = timezone('utc'::text, now());
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS set_meta_capi_outbox_updated_at ON public.meta_capi_outbox;
CREATE TRIGGER set_meta_capi_outbox_updated_at
BEFORE UPDATE ON public.meta_capi_outbox
FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ==============================================================================
-- 3. EXTEND EXISTING public.meta_conversion_logs (NO DUPLICATE LOG TABLE)
-- ==============================================================================
ALTER TABLE public.meta_conversion_logs ADD COLUMN IF NOT EXISTS event_id TEXT;
ALTER TABLE public.meta_conversion_logs ADD COLUMN IF NOT EXISTS integration_type TEXT;
ALTER TABLE public.meta_conversion_logs ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
ALTER TABLE public.meta_conversion_logs ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_conv_logs_event_id_success
    ON public.meta_conversion_logs (event_id)
    WHERE event_id IS NOT NULL AND status = 'success';

CREATE INDEX IF NOT EXISTS idx_meta_conv_logs_integration_created
    ON public.meta_conversion_logs (integration_type, created_at DESC);

-- ==============================================================================
-- 4. EVENT GENERATION TRIGGER ON public.leads
--    - Enqueues Website 'Lead' on INSERT when lead_source = 'website'
--    - Enqueues CRM 'New Lead' when meta_lead_id is inserted or newly attached
--    - Enqueues CRM lifecycle events on lead_status changes for Meta leads
--    - Requires qualification_status = 'QUALIFIED' before enqueuing 'Qualified'
--    - Never enqueues 'Purchase' automatically on BOOKED
--    - Ignores unchanged status updates and prevents duplicates via ON CONFLICT
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.enqueue_meta_capi_outbox_events()
RETURNS TRIGGER AS $$
DECLARE
    v_event_name TEXT;
    v_event_id TEXT;
    v_event_time BIGINT;
    v_now_epoch BIGINT := EXTRACT(EPOCH FROM timezone('utc'::text, now()))::bigint;
BEGIN
    -- A. INSERT: New lead acquisition events
    IF TG_OP = 'INSERT' THEN
        IF NEW.meta_lead_id IS NOT NULL THEN
            v_event_time := EXTRACT(
                EPOCH FROM COALESCE(NEW.meta_lead_created_at, NEW.created_at, timezone('utc'::text, now()))
            )::bigint;
            INSERT INTO public.meta_capi_outbox (
                lead_id, integration_type, event_name, event_time, event_id, status
            ) VALUES (
                NEW.id,
                'crm',
                'New Lead',
                v_event_time,
                'crm_' || NEW.meta_lead_id || '_new_lead',
                'pending'
            )
            ON CONFLICT (event_id) DO NOTHING;
        END IF;

        IF NEW.lead_source::text = 'website' THEN
            v_event_time := EXTRACT(
                EPOCH FROM COALESCE(NEW.created_at, timezone('utc'::text, now()))
            )::bigint;
            INSERT INTO public.meta_capi_outbox (
                lead_id, integration_type, event_name, event_time, event_id, status
            ) VALUES (
                NEW.id,
                'website',
                'Lead',
                v_event_time,
                'web_' || NEW.id::text || '_lead',
                'pending'
            )
            ON CONFLICT (event_id) DO NOTHING;
        END IF;

        RETURN NEW;
    END IF;

    -- B. UPDATE: Meta Instant Form attribution newly attached to an existing lead
    IF TG_OP = 'UPDATE' AND OLD.meta_lead_id IS NULL AND NEW.meta_lead_id IS NOT NULL THEN
        v_event_time := EXTRACT(
            EPOCH FROM COALESCE(NEW.meta_lead_created_at, timezone('utc'::text, now()))
        )::bigint;
        INSERT INTO public.meta_capi_outbox (
            lead_id, integration_type, event_name, event_time, event_id, status
        ) VALUES (
            NEW.id,
            'crm',
            'New Lead',
            v_event_time,
            'crm_' || NEW.meta_lead_id || '_new_lead',
            'pending'
        )
        ON CONFLICT (event_id) DO NOTHING;
    END IF;

    -- C. UPDATE: Lifecycle status changes for Meta Instant Form (CRM) leads
    IF TG_OP = 'UPDATE' AND NEW.meta_lead_id IS NOT NULL THEN
        IF NEW.lead_status::text IS DISTINCT FROM OLD.lead_status::text THEN
            v_event_name := CASE NEW.lead_status::text
                WHEN 'CONTACTED' THEN 'Contacted'
                WHEN 'QUALIFIED' THEN
                    CASE
                        WHEN NEW.qualification_status::text = 'QUALIFIED' THEN 'Qualified'
                        ELSE NULL
                    END
                WHEN 'FOLLOW_UP' THEN 'Follow-up'
                WHEN 'PAYMENT_PENDING' THEN 'Payment Pending'
                WHEN 'BOOKED' THEN 'Booking Confirmed'
                WHEN 'COMPLETED' THEN 'Tour Completed'
                WHEN 'LOST' THEN 'Lost'
                ELSE NULL
            END;

            IF v_event_name IS NOT NULL THEN
                v_event_id := 'crm_' || NEW.meta_lead_id || '_' ||
                    lower(regexp_replace(v_event_name, '[^A-Za-z0-9]+', '_', 'g'));

                INSERT INTO public.meta_capi_outbox (
                    lead_id, integration_type, event_name, event_time, event_id, status
                ) VALUES (
                    NEW.id,
                    'crm',
                    v_event_name,
                    v_now_epoch,
                    v_event_id,
                    'pending'
                )
                ON CONFLICT (event_id) DO NOTHING;
            END IF;
        ELSIF NEW.lead_status::text = 'QUALIFIED'
          AND NEW.qualification_status::text = 'QUALIFIED'
          AND OLD.qualification_status::text IS DISTINCT FROM 'QUALIFIED' THEN
            INSERT INTO public.meta_capi_outbox (
                lead_id, integration_type, event_name, event_time, event_id, status
            ) VALUES (
                NEW.id,
                'crm',
                'Qualified',
                v_now_epoch,
                'crm_' || NEW.meta_lead_id || '_qualified',
                'pending'
            )
            ON CONFLICT (event_id) DO NOTHING;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION public.enqueue_meta_capi_outbox_events() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_enqueue_meta_capi_outbox ON public.leads;
CREATE TRIGGER trg_enqueue_meta_capi_outbox
AFTER INSERT OR UPDATE ON public.leads
FOR EACH ROW EXECUTE FUNCTION public.enqueue_meta_capi_outbox_events();

-- ==============================================================================
-- 5. ATOMIC CLAIM RPC FOR BACKGROUND WORKER (FOR UPDATE SKIP LOCKED)
--    - Moves permanently exhausted expired locks to 'dead'
--    - Claims pending/retry rows due now plus stale processing locks
--    - Increments attempts and sets locked_at/locked_by atomically
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.claim_meta_capi_outbox(
    p_batch_size INTEGER DEFAULT 20,
    p_worker_id TEXT DEFAULT 'worker',
    p_lock_timeout_seconds INTEGER DEFAULT 300
)
RETURNS SETOF public.meta_capi_outbox AS $$
DECLARE
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_stale_cutoff TIMESTAMPTZ := v_now - make_interval(secs => GREATEST(30, p_lock_timeout_seconds));
    v_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_batch_size, 20), 100));
BEGIN
    -- First, move stale processing rows that have exhausted max_attempts to dead-letter
    UPDATE public.meta_capi_outbox
    SET status = 'dead',
        locked_at = NULL,
        locked_by = NULL,
        last_error = COALESCE(last_error, 'Worker lock expired after max_attempts exhausted'),
        updated_at = v_now
    WHERE id IN (
        SELECT o.id
        FROM public.meta_capi_outbox o
        WHERE o.status = 'processing'
          AND (o.locked_at IS NULL OR o.locked_at < v_stale_cutoff)
          AND o.attempts >= o.max_attempts
        FOR UPDATE SKIP LOCKED
    );

    -- Atomically claim due pending/retry rows and reclaim stale processing rows
    RETURN QUERY
    WITH claimable AS (
        SELECT o.id
        FROM public.meta_capi_outbox o
        WHERE (
            (o.status IN ('pending', 'retry') AND o.next_attempt_at <= v_now)
            OR (o.status = 'processing' AND (o.locked_at IS NULL OR o.locked_at < v_stale_cutoff))
        )
          AND o.attempts < o.max_attempts
        ORDER BY o.next_attempt_at ASC, o.created_at ASC
        LIMIT v_limit
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.meta_capi_outbox target
    SET status = 'processing',
        attempts = target.attempts + 1,
        locked_at = v_now,
        locked_by = COALESCE(NULLIF(p_worker_id, ''), 'worker'),
        updated_at = v_now
    FROM claimable
    WHERE target.id = claimable.id
    RETURNING target.*;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- ==============================================================================
-- 6. SECURITY: RESTRICT OUTBOX & RPC TO TRUSTED SERVER (service_role ONLY)
-- ==============================================================================
ALTER TABLE public.meta_capi_outbox ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.meta_capi_outbox FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.meta_capi_outbox TO service_role;

REVOKE ALL ON FUNCTION public.claim_meta_capi_outbox(INTEGER, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_meta_capi_outbox(INTEGER, TEXT, INTEGER) TO service_role;

-- Optional: disallow browser clients from inserting/updating meta_conversion_logs directly
REVOKE INSERT, UPDATE, DELETE ON TABLE public.meta_conversion_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.meta_conversion_logs TO service_role;
