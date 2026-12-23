import type { SupabaseClient } from '@supabase/supabase-js';
import type { Lead, LeadPipelineStage, MetaPlatform, QualificationStatus } from '../types/crm';
import { normalizePhoneNumber } from '../utils/phone';
import {
  DEFAULT_META_API_VERSION,
  DEFAULT_REQUEST_TIMEOUT_MS,
  buildCrmEventPayload,
  buildWebsiteEventPayload,
  computeBackoffSeconds,
  sendMetaCapiEvent,
  type MetaCapiDispatchResult,
  type MetaCapiIntegrationType,
  type MetaCapiPayload,
  type MetaCapiRequestOptions,
} from './meta-capi';

/**
 * Centralized mapping from CRM pipeline stage to Meta CRM conversion event name.
 * Note: BOOKED maps to "Booking Confirmed" — NEVER to "Purchase".
 */
export const CRM_STATUS_TO_META_EVENT: Partial<Record<LeadPipelineStage, string>> = {
  CONTACTED: 'Contacted',
  QUALIFIED: 'Qualified',
  FOLLOW_UP: 'Follow-up',
  PAYMENT_PENDING: 'Payment Pending',
  BOOKED: 'Booking Confirmed',
  COMPLETED: 'Tour Completed',
  LOST: 'Lost',
};

export function getMetaEventNameForStatus(
  status: LeadPipelineStage,
  qualificationStatus?: QualificationStatus | null
): string | null {
  if (status === 'QUALIFIED' && qualificationStatus !== 'QUALIFIED') {
    return null;
  }
  return CRM_STATUS_TO_META_EVENT[status] || null;
}

export function buildEventIdForWebsiteLead(leadId: string, eventName = 'Lead'): string {
  const slug = eventName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return `web_${leadId}_${slug}`;
}

export function buildEventIdForCrmLead(metaLeadId: string, eventName: string): string {
  const slug = eventName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return `crm_${metaLeadId.trim()}_${slug}`;
}

export interface MetaLeadFieldDataItem {
  name?: string;
  values?: string[];
}

export interface MetaGraphLeadResponse {
  id?: string;
  created_time?: string;
  ad_id?: string;
  form_id?: string;
  platform?: string;
  field_data?: MetaLeadFieldDataItem[];
  error?: { message?: string; code?: number; fbtrace_id?: string };
}

export interface NormalizedMetaLead {
  meta_lead_id: string;
  meta_page_id: string | null;
  meta_form_id: string | null;
  meta_ad_id: string | null;
  meta_lead_created_at: string | null;
  meta_platform: MetaPlatform;
  lead_source: 'Facebook' | 'Instagram';
  name: string;
  email: string | null;
  phone: string;
  interested_destination: string | null;
  travel_dates: string | null;
  number_of_travelers: number | null;
  estimated_budget: number | null;
}

function getFieldValue(fieldData: MetaLeadFieldDataItem[] | undefined, keys: string[]): string | null {
  if (!Array.isArray(fieldData)) return null;
  const loweredKeys = keys.map((k) => k.toLowerCase());
  for (const field of fieldData) {
    const name = typeof field.name === 'string' ? field.name.trim().toLowerCase() : '';
    if (!name) continue;
    if (loweredKeys.includes(name) && Array.isArray(field.values) && field.values.length > 0) {
      const value = field.values.find((v) => typeof v === 'string' && v.trim() !== '');
      if (value) return value.trim();
    }
  }
  return null;
}

export function normalizeMetaPlatform(rawPlatform?: string | null): MetaPlatform {
  if (typeof rawPlatform !== 'string') return 'unknown';
  const lowered = rawPlatform.trim().toLowerCase();
  if (lowered === 'ig' || lowered === 'instagram') return 'instagram';
  if (lowered === 'fb' || lowered === 'facebook') return 'facebook';
  return 'unknown';
}

export function parseGraphLeadResponse(
  raw: MetaGraphLeadResponse,
  webhookMeta?: { leadgenId?: string; pageId?: string | null; formId?: string | null; adId?: string | null }
): NormalizedMetaLead {
  const fieldData = raw.field_data;
  const metaLeadId = String(raw.id || webhookMeta?.leadgenId || '').trim();
  const metaPlatform = normalizeMetaPlatform(raw.platform);

  const fullName =
    getFieldValue(fieldData, ['full_name', 'name']) ||
    [
      getFieldValue(fieldData, ['first_name']),
      getFieldValue(fieldData, ['last_name']),
    ]
      .filter(Boolean)
      .join(' ') ||
    'Meta Lead Enquiry';

  const rawEmail = getFieldValue(fieldData, ['email', 'email_address']);
  const rawPhone = getFieldValue(fieldData, ['phone_number', 'phone', 'whatsapp_number', 'mobile']);
  const phone = normalizePhoneNumber(rawPhone || '');

  const rawTravelers = getFieldValue(fieldData, ['number_of_travelers', 'travelers', 'guests', 'pax']);
  const parsedTravelers = rawTravelers ? parseInt(rawTravelers.replace(/[^\d]/g, ''), 10) : NaN;

  const rawBudget = getFieldValue(fieldData, ['estimated_budget', 'budget', 'approx_budget']);
  const parsedBudget = rawBudget ? parseFloat(rawBudget.replace(/[^\d.]/g, '')) : NaN;

  const createdTime =
    raw.created_time && !Number.isNaN(Date.parse(raw.created_time))
      ? new Date(raw.created_time).toISOString()
      : null;

  return {
    meta_lead_id: metaLeadId,
    meta_page_id: webhookMeta?.pageId || null,
    meta_form_id: raw.form_id || webhookMeta?.formId || null,
    meta_ad_id: raw.ad_id || webhookMeta?.adId || null,
    meta_lead_created_at: createdTime,
    meta_platform: metaPlatform,
    // Preserve actual placement when known; default to Facebook only as CRM source enum fallback
    lead_source: metaPlatform === 'instagram' ? 'Instagram' : 'Facebook',
    name: fullName.trim() || 'Meta Lead Enquiry',
    email: rawEmail ? rawEmail.trim().toLowerCase() : null,
    phone,
    interested_destination: getFieldValue(fieldData, ['destination', 'interested_destination', 'tour_package', 'package']),
    travel_dates: getFieldValue(fieldData, ['travel_dates', 'travel_date', 'departure_date', 'dates']),
    number_of_travelers: Number.isFinite(parsedTravelers) && parsedTravelers > 0 ? parsedTravelers : null,
    estimated_budget: Number.isFinite(parsedBudget) && parsedBudget >= 0 ? parsedBudget : null,
  };
}

export interface FetchMetaLeadResult {
  success: boolean;
  lead?: NormalizedMetaLead;
  responseCode?: number;
  error?: string;
}

export async function fetchMetaLeadDetails(
  leadgenId: string,
  options?: {
    pageAccessToken?: string;
    apiVersion?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    pageId?: string | null;
    formId?: string | null;
    adId?: string | null;
  }
): Promise<FetchMetaLeadResult> {
  const token = options?.pageAccessToken ?? process.env.META_PAGE_ACCESS_TOKEN;
  const apiVersion = options?.apiVersion ?? process.env.META_API_VERSION ?? DEFAULT_META_API_VERSION;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  if (!token) {
    return {
      success: false,
      error: 'META_PAGE_ACCESS_TOKEN is not configured on the server.',
    };
  }

  const fields = 'id,created_time,ad_id,form_id,platform,field_data';
  const endpoint = `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(leadgenId)}?fields=${encodeURIComponent(fields)}`;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: controller.signal,
    });

    const rawText = await response.text();
    let json: MetaGraphLeadResponse | null = null;
    if (rawText) {
      try {
        json = JSON.parse(rawText) as MetaGraphLeadResponse;
      } catch {
        json = null;
      }
    }

    if (!response.ok || !json) {
      return {
        success: false,
        responseCode: response.status,
        error: json?.error?.message || `Meta Graph API lead retrieval failed (HTTP ${response.status})`,
      };
    }

    const lead = parseGraphLeadResponse(json, {
      leadgenId,
      pageId: options?.pageId ?? null,
      formId: options?.formId ?? null,
      adId: options?.adId ?? null,
    });

    return {
      success: true,
      responseCode: response.status,
      lead,
    };
  } catch (err: unknown) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      success: false,
      error: isAbort
        ? `Meta Graph API request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : 'Network failure retrieving Meta lead details',
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface MetaCapiOutboxRow {
  id: string;
  lead_id: string;
  integration_type: MetaCapiIntegrationType;
  event_name: string;
  event_time: number;
  event_id: string;
  status: 'pending' | 'processing' | 'retry' | 'sent' | 'dead';
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;
  locked_at?: string | null;
  locked_by?: string | null;
}

export interface ProcessOutboxOptions extends MetaCapiRequestOptions {
  batchSize?: number;
  workerId?: string;
  lockTimeoutSeconds?: number;
  sender?: (payload: MetaCapiPayload, options?: MetaCapiRequestOptions) => Promise<MetaCapiDispatchResult>;
  now?: () => Date;
  jitterFactor?: number;
}

export interface ProcessOutboxSummary {
  claimed: number;
  sent: number;
  retried: number;
  dead: number;
  configErrors: number;
}

export async function processMetaCapiOutboxBatch(
  adminClient: SupabaseClient,
  options?: ProcessOutboxOptions
): Promise<ProcessOutboxSummary> {
  const batchSize = options?.batchSize ?? 20;
  const workerId = options?.workerId ?? `worker_${Date.now()}`;
  const lockTimeoutSeconds = options?.lockTimeoutSeconds ?? 300;
  const sender = options?.sender ?? sendMetaCapiEvent;
  const nowFn = options?.now ?? (() => new Date());

  const { data: claimedRows, error: claimError } = await adminClient.rpc(
    'claim_meta_capi_outbox',
    {
      p_batch_size: batchSize,
      p_worker_id: workerId,
      p_lock_timeout_seconds: lockTimeoutSeconds,
    }
  );

  if (claimError) {
    throw new Error(`Failed to claim meta_capi_outbox batch: ${claimError.message}`);
  }

  const rows = (Array.isArray(claimedRows) ? claimedRows : []) as MetaCapiOutboxRow[];
  const summary: ProcessOutboxSummary = {
    claimed: rows.length,
    sent: 0,
    retried: 0,
    dead: 0,
    configErrors: 0,
  };

  for (const row of rows) {
    const now = nowFn();
    const nowIso = now.toISOString();

    const { data: leadRow, error: leadErr } = await adminClient
      .from('leads')
      .select(
        'id, email, phone, meta_lead_id, fbp, fbc, event_source_url, client_user_agent, client_ip_address, created_at, ctwa_clid'
      )
      .eq('id', row.lead_id)
      .maybeSingle();

    if (leadErr || !leadRow) {
      const errorMessage = leadErr
        ? `Lead lookup failed: ${leadErr.message}`
        : 'Associated lead record no longer exists';
      const classification = leadErr ? 'retry' : 'dead';
      const shouldRetry = classification === 'retry' && row.attempts < row.max_attempts;

      if (shouldRetry) {
        const delaySeconds = computeBackoffSeconds(row.attempts, {
          jitterFactor: options?.jitterFactor,
        });
        await adminClient
          .from('meta_capi_outbox')
          .update({
            status: 'retry',
            next_attempt_at: new Date(now.getTime() + delaySeconds * 1000).toISOString(),
            locked_at: null,
            locked_by: null,
            last_error: errorMessage,
          })
          .eq('id', row.id);
        summary.retried++;
      } else {
        await adminClient
          .from('meta_capi_outbox')
          .update({
            status: 'dead',
            locked_at: null,
            locked_by: null,
            last_error: errorMessage,
          })
          .eq('id', row.id);
        summary.dead++;
      }

      await adminClient.from('meta_conversion_logs').insert({
        lead_id: row.lead_id,
        event_name: row.event_name,
        event_id: row.event_id,
        integration_type: row.integration_type,
        event_time: Number(row.event_time),
        status: 'failed',
        response_code: null,
        response_body: null,
        error_message: errorMessage,
        attempt_count: row.attempts,
      });
      continue;
    }

    const typedLead = leadRow as Partial<Lead> & { id: string };
    const payload: MetaCapiPayload =
      row.integration_type === 'website'
        ? buildWebsiteEventPayload(typedLead, row.event_name, {
            eventId: row.event_id,
            eventTime: Number(row.event_time),
          })
        : buildCrmEventPayload(typedLead, row.event_name, {
            eventId: row.event_id,
            eventTime: Number(row.event_time),
            leadEventSource: options?.leadEventSource,
          });

    const result = await sender(payload, options);

    if (result.success) {
      const responseSnapshot = result.rawResponse || {
        events_received: result.eventsReceived ?? 1,
        fbtrace_id: result.fbtraceId,
      };

      const { error: logErr } = await adminClient.from('meta_conversion_logs').insert({
        lead_id: row.lead_id,
        event_name: row.event_name,
        event_id: row.event_id,
        integration_type: row.integration_type,
        ctwa_clid: typedLead.ctwa_clid || null,
        event_time: Number(row.event_time),
        status: 'success',
        response_code: result.responseCode ?? 200,
        response_body: responseSnapshot,
        error_message: null,
        delivered_at: nowIso,
        attempt_count: row.attempts,
      });
      if (logErr && logErr.code !== '23505') {
        console.warn('Could not insert meta_conversion_logs success row:', logErr.message);
      }

      await adminClient
        .from('meta_capi_outbox')
        .update({
          status: 'sent',
          delivered_at: nowIso,
          locked_at: null,
          locked_by: null,
          response_body: responseSnapshot,
          last_error: null,
        })
        .eq('id', row.id);

      // Only mark meta_conversion_sent = true after confirmed HTTP 2xx from Meta
      await adminClient
        .from('leads')
        .update({
          meta_conversion_sent: true,
          meta_conversion_sent_at: nowIso,
          meta_conversion_response: responseSnapshot,
        })
        .eq('id', row.lead_id);

      summary.sent++;
      continue;
    }

    // Failure path: classify & decide retry vs dead-letter
    const classification = result.classification ?? 'retry';
    const isConfigError = classification === 'config_error';
    const shouldRetry = classification === 'retry' && row.attempts < row.max_attempts;

    if (isConfigError) {
      summary.configErrors++;
      console.error('[Meta CAPI Configuration Alert]', {
        eventId: row.event_id,
        integrationType: row.integration_type,
        responseCode: result.responseCode,
        error: result.error,
      });
    }

    await adminClient.from('meta_conversion_logs').insert({
      lead_id: row.lead_id,
      event_name: row.event_name,
      event_id: row.event_id,
      integration_type: row.integration_type,
      ctwa_clid: typedLead.ctwa_clid || null,
      event_time: Number(row.event_time),
      status: 'failed',
      response_code: result.responseCode ?? null,
      response_body: result.rawResponse || null,
      error_message: result.error || 'Meta CAPI delivery failed',
      attempt_count: row.attempts,
    });

    if (shouldRetry) {
      const delaySeconds = computeBackoffSeconds(row.attempts, {
        retryAfterSeconds: result.retryAfterSeconds,
        jitterFactor: options?.jitterFactor,
      });
      await adminClient
        .from('meta_capi_outbox')
        .update({
          status: 'retry',
          next_attempt_at: new Date(now.getTime() + delaySeconds * 1000).toISOString(),
          locked_at: null,
          locked_by: null,
          response_body: result.rawResponse || null,
          last_error: result.error || 'Transient failure scheduled for retry',
        })
        .eq('id', row.id);
      summary.retried++;
    } else {
      await adminClient
        .from('meta_capi_outbox')
        .update({
          status: 'dead',
          locked_at: null,
          locked_by: null,
          response_body: result.rawResponse || null,
          last_error: result.error || 'Permanent failure moved to dead-letter state',
        })
        .eq('id', row.id);
      summary.dead++;
    }
  }

  return summary;
}
