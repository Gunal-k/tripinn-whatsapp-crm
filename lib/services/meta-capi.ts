import crypto from 'node:crypto';
import type { Lead } from '../types/crm';
import { normalizePhoneNumber } from '../utils/phone';

export const DEFAULT_META_API_VERSION = 'v27.0';
export const DEFAULT_LEAD_EVENT_SOURCE = 'Tripinn Holidays';
export const DEFAULT_MAX_RETRY_SECONDS = 3840; // 64 minutes (8th exponential step from 30s)
export const DEFAULT_MAX_RETRY_AFTER_SECONDS = 86400; // 24 hours cap for Retry-After
export const DEFAULT_REQUEST_TIMEOUT_MS = 10000;

export type MetaCapiIntegrationType = 'website' | 'crm';
export type MetaErrorClassification = 'retry' | 'dead' | 'config_error' | 'data_quality';

export interface MetaWebsiteEventPayload {
  event_name: string;
  event_time: number;
  event_id: string;
  action_source: 'website';
  event_source_url?: string;
  user_data: {
    em?: string[];
    ph?: string[];
    fbp?: string;
    fbc?: string;
    client_user_agent?: string;
    client_ip_address?: string;
  };
}

export interface MetaCrmEventPayload {
  event_name: string;
  event_time: number;
  event_id: string;
  action_source: 'system_generated';
  user_data: {
    lead_id?: string;
    em?: string[];
    ph?: string[];
  };
  custom_data: {
    event_source: 'crm';
    lead_event_source: string;
  };
}

export type MetaCapiPayload = MetaWebsiteEventPayload | MetaCrmEventPayload;

export interface MetaCapiRequestOptions {
  datasetId?: string;
  accessToken?: string;
  apiVersion?: string;
  testEventCode?: string;
  leadEventSource?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface MetaCapiDispatchResult {
  success: boolean;
  responseCode?: number;
  eventsReceived?: number;
  fbtraceId?: string;
  rawResponse?: Record<string, unknown>;
  error?: string;
  errorCode?: number;
  classification?: MetaErrorClassification;
  retryAfterSeconds?: number | null;
}

export interface MetaPayloadOptions {
  eventId?: string;
  eventTime?: number;
  leadEventSource?: string;
}

export function sha256(value: string): string {
  return crypto
    .createHash('sha256')
    .update(value.trim().toLowerCase())
    .digest('hex');
}

export function hashEmail(email?: string | null): string | undefined {
  if (typeof email !== 'string') return undefined;
  const trimmed = email.trim().toLowerCase();
  if (!trimmed) return undefined;
  return sha256(trimmed);
}

export function hashPhone(phone?: string | null): string | undefined {
  if (typeof phone !== 'string') return undefined;
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) return undefined;
  return sha256(normalized);
}

function sanitizeHttpUrl(rawUrl?: string | null): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolveMetaApiConfig(options?: MetaCapiRequestOptions) {
  return {
    datasetId: options?.datasetId ?? process.env.META_DATASET_ID,
    accessToken: options?.accessToken ?? process.env.META_CONVERSIONS_API_TOKEN,
    apiVersion: options?.apiVersion ?? process.env.META_API_VERSION ?? DEFAULT_META_API_VERSION,
    testEventCode: options?.testEventCode ?? process.env.META_TEST_EVENT_CODE,
    leadEventSource: options?.leadEventSource ?? DEFAULT_LEAD_EVENT_SOURCE,
    timeoutMs: options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  };
}

export function buildWebsiteEventPayload(
  lead: Partial<Lead> & { id: string },
  eventName = 'Lead',
  options?: MetaPayloadOptions
): MetaWebsiteEventPayload {
  const userData: MetaWebsiteEventPayload['user_data'] = {};
  const em = hashEmail(lead.email);
  const ph = hashPhone(lead.phone);

  if (em) userData.em = [em];
  if (ph) userData.ph = [ph];
  if (typeof lead.fbp === 'string' && lead.fbp.trim()) userData.fbp = lead.fbp.trim();
  if (typeof lead.fbc === 'string' && lead.fbc.trim()) userData.fbc = lead.fbc.trim();
  if (typeof lead.client_user_agent === 'string' && lead.client_user_agent.trim()) {
    userData.client_user_agent = lead.client_user_agent.trim();
  }
  if (typeof lead.client_ip_address === 'string' && lead.client_ip_address.trim()) {
    userData.client_ip_address = lead.client_ip_address.trim();
  }

  const eventTime =
    typeof options?.eventTime === 'number' && Number.isFinite(options.eventTime)
      ? Math.floor(options.eventTime)
      : lead.created_at
        ? Math.floor(new Date(lead.created_at).getTime() / 1000)
        : Math.floor(Date.now() / 1000);

  const eventSlug = eventName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const eventSourceUrl = sanitizeHttpUrl(lead.event_source_url);

  const payload: MetaWebsiteEventPayload = {
    event_name: eventName,
    event_time: eventTime,
    event_id: options?.eventId || `web_${lead.id}_${eventSlug}`,
    action_source: 'website',
    user_data: userData,
  };

  if (eventSourceUrl) {
    payload.event_source_url = eventSourceUrl;
  }

  return payload;
}

export function buildCrmEventPayload(
  lead: Partial<Lead> & { id: string },
  eventName: string,
  options?: MetaPayloadOptions
): MetaCrmEventPayload {
  const userData: MetaCrmEventPayload['user_data'] = {};

  // Meta-generated lead_id MUST remain unchanged and unhashed
  if (typeof lead.meta_lead_id === 'string' && lead.meta_lead_id.trim()) {
    userData.lead_id = lead.meta_lead_id.trim();
  }

  const em = hashEmail(lead.email);
  const ph = hashPhone(lead.phone);
  if (em) userData.em = [em];
  if (ph) userData.ph = [ph];

  const eventTime =
    typeof options?.eventTime === 'number' && Number.isFinite(options.eventTime)
      ? Math.floor(options.eventTime)
      : Math.floor(Date.now() / 1000);

  const eventSlug = eventName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const identifierKey = userData.lead_id || lead.id;

  return {
    event_name: eventName,
    event_time: eventTime,
    event_id: options?.eventId || `crm_${identifierKey}_${eventSlug}`,
    action_source: 'system_generated',
    user_data: userData,
    custom_data: {
      event_source: 'crm',
      lead_event_source: options?.leadEventSource || DEFAULT_LEAD_EVENT_SOURCE,
    },
  };
}

export function hasMatchingUserIdentifiers(payload: MetaCapiPayload): boolean {
  const ud = payload.user_data;
  if ('lead_id' in ud && ud.lead_id) return true;
  if (ud.em && ud.em.length > 0) return true;
  if (ud.ph && ud.ph.length > 0) return true;
  if ('fbp' in ud && ud.fbp) return true;
  if ('fbc' in ud && ud.fbc) return true;
  return false;
}

export function parseRetryAfterSeconds(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0
      ? Math.min(seconds, DEFAULT_MAX_RETRY_AFTER_SECONDS)
      : null;
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isNaN(targetMs)) return null;
  const diffSeconds = Math.ceil((targetMs - Date.now()) / 1000);
  if (diffSeconds < 0) return 0;
  return Math.min(diffSeconds, DEFAULT_MAX_RETRY_AFTER_SECONDS);
}

export function classifyMetaError(
  responseCode?: number,
  errorMessage?: string,
  errorCode?: number
): MetaErrorClassification {
  // Network error / timeout without HTTP response
  if (responseCode === undefined) {
    return 'retry';
  }

  // Rate limit or transient server errors
  if (responseCode === 429 || responseCode === 500 || responseCode === 502 || responseCode === 503 || responseCode === 504) {
    return 'retry';
  }

  // Authentication / authorization / invalid token
  if (responseCode === 401 || responseCode === 403 || errorCode === 190 || errorCode === 10 || errorCode === 200) {
    return 'config_error';
  }

  // Invalid or inaccessible Dataset ID
  if (
    errorCode === 803 ||
    (typeof errorMessage === 'string' && /dataset|pixel.*(not found|invalid|does not exist)|unsupported post request/i.test(errorMessage))
  ) {
    return 'config_error';
  }

  // Client validation / malformed payload errors
  if (responseCode >= 400 && responseCode < 500) {
    return 'dead';
  }

  return 'retry';
}

export function computeBackoffSeconds(
  attempt: number,
  options?: {
    retryAfterSeconds?: number | null;
    maxSeconds?: number;
    jitterFactor?: number;
  }
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const maxSeconds = options?.maxSeconds ?? DEFAULT_MAX_RETRY_SECONDS;
  const baseSeconds = Math.min(30 * Math.pow(2, safeAttempt - 1), maxSeconds);

  // Random jitter between 0.8x and 1.2x (deterministic override supported for tests)
  const jitter = options?.jitterFactor ?? 0.8 + Math.random() * 0.4;
  const jittered = Math.round(baseSeconds * jitter);

  if (typeof options?.retryAfterSeconds === 'number' && Number.isFinite(options.retryAfterSeconds)) {
    return Math.min(
      Math.max(jittered, Math.ceil(options.retryAfterSeconds)),
      DEFAULT_MAX_RETRY_AFTER_SECONDS
    );
  }

  return Math.max(1, jittered);
}

export async function sendMetaCapiEvent(
  payload: MetaCapiPayload,
  options?: MetaCapiRequestOptions
): Promise<MetaCapiDispatchResult> {
  if (!hasMatchingUserIdentifiers(payload)) {
    return {
      success: false,
      classification: 'data_quality',
      error: 'Missing required customer matching identifiers for Meta CAPI event.',
    };
  }

  const { datasetId, accessToken, apiVersion, testEventCode, timeoutMs } = resolveMetaApiConfig(options);

  if (!datasetId || !accessToken) {
    return {
      success: false,
      classification: 'config_error',
      error: 'Meta CAPI credentials (META_DATASET_ID or META_CONVERSIONS_API_TOKEN) are missing.',
    };
  }

  const endpoint = `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(datasetId)}/events`;
  const body: Record<string, unknown> = { data: [payload] };
  if (testEventCode) {
    body.test_event_code = testEventCode;
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'));
    const rawText = await response.text();
    let responseData: Record<string, unknown> | null = null;

    if (rawText) {
      try {
        responseData = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        responseData = { raw: rawText.slice(0, 1000) };
      }
    }

    if (!response.ok) {
      const errObj = responseData?.error as
        | { message?: string; code?: number; fbtrace_id?: string }
        | undefined;
      const errorMessage = errObj?.message || `Meta CAPI error (HTTP ${response.status})`;
      const errorCode = typeof errObj?.code === 'number' ? errObj.code : undefined;

      return {
        success: false,
        responseCode: response.status,
        error: errorMessage,
        errorCode,
        fbtraceId: typeof errObj?.fbtrace_id === 'string' ? errObj.fbtrace_id : undefined,
        rawResponse: responseData || undefined,
        classification: classifyMetaError(response.status, errorMessage, errorCode),
        retryAfterSeconds,
      };
    }

    const eventsReceived =
      typeof responseData?.events_received === 'number'
        ? responseData.events_received
        : undefined;

    if (eventsReceived !== undefined && eventsReceived < 1) {
      return {
        success: false,
        responseCode: response.status,
        eventsReceived,
        rawResponse: responseData || undefined,
        classification: 'dead',
        error: 'Meta CAPI returned 0 events_received.',
      };
    }

    return {
      success: true,
      responseCode: response.status,
      eventsReceived: eventsReceived ?? 1,
      fbtraceId:
        typeof responseData?.fbtrace_id === 'string' ? responseData.fbtrace_id : undefined,
      rawResponse: responseData || undefined,
    };
  } catch (err: unknown) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const message = isAbort
      ? `Meta CAPI request timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : 'Network error contacting Meta CAPI';
    return {
      success: false,
      classification: 'retry',
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

export const metaCapiService = {
  sha256,
  hashEmail,
  hashPhone,
  buildWebsiteEventPayload,
  buildCrmEventPayload,
  classifyMetaError,
  computeBackoffSeconds,
  parseRetryAfterSeconds,
  sendMetaCapiEvent,
};
