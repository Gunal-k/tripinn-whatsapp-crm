import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '../../../../lib/supabase/admin';
import { websiteLeadSchema } from '../../../../lib/validations/lead';
import { buildEventIdForWebsiteLead } from '../../../../lib/services/meta-crm-capi';

const MAX_BODY_BYTES = 64 * 1024; // 64 KB
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 10;

// Lightweight per-instance rate limiter (supplement with WAF/Upstash in multi-instance production)
const rateLimitBuckets = new Map<string, number[]>();

function getCorsHeaders(origin: string | null): Record<string, string> {
  const allowlistRaw = process.env.ALLOWED_WEBSITE_ORIGINS || '';
  const allowlist = allowlistRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };

  if (origin && allowlist.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }

  return headers;
}

function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return true; // Non-browser / server-to-server request
  const allowlistRaw = process.env.ALLOWED_WEBSITE_ORIGINS || '';
  const allowlist = allowlistRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // If allowlist is configured, enforce strict membership
  if (allowlist.length > 0) {
    return allowlist.includes(origin);
  }
  return true;
}

function extractTrustedClientIp(req: NextRequest): string | null {
  const candidates = [
    req.headers.get('x-real-ip'),
    req.headers.get('x-forwarded-for')?.split(',')[0],
  ];

  for (const raw of candidates) {
    const ip = raw?.trim();
    if (!ip || ip.length > 45) continue;
    // Basic IPv4 / IPv6 sanity check
    if (/^[0-9a-fA-F:.]+$/.test(ip)) {
      return ip;
    }
  }
  return null;
}

function checkRateLimit(key: string): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const timestamps = (rateLimitBuckets.get(key) || []).filter((t) => t > windowStart);

  if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    const oldest = timestamps[0] || now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
    rateLimitBuckets.set(key, timestamps);
    return { allowed: false, retryAfterSeconds };
  }

  timestamps.push(now);
  rateLimitBuckets.set(key, timestamps);

  // Opportunistic cleanup to keep memory bounded
  if (rateLimitBuckets.size > 1000) {
    for (const [k, list] of rateLimitBuckets.entries()) {
      const fresh = list.filter((t) => t > windowStart);
      if (fresh.length === 0) {
        rateLimitBuckets.delete(k);
      } else {
        rateLimitBuckets.set(k, fresh);
      }
    }
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin');
  if (!isOriginAllowed(origin)) {
    return new NextResponse(null, { status: 403 });
  }
  return new NextResponse(null, {
    status: 204,
    headers: getCorsHeaders(origin),
  });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get('origin');
  const corsHeaders = getCorsHeaders(origin);

  if (!isOriginAllowed(origin)) {
    return NextResponse.json(
      { error: 'Origin not allowed' },
      { status: 403, headers: corsHeaders }
    );
  }

  const contentLength = Number(req.headers.get('content-length') || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json(
      { error: 'Payload too large' },
      { status: 413, headers: corsHeaders }
    );
  }

  const clientIp = extractTrustedClientIp(req);
  const rateLimit = checkRateLimit(clientIp || 'unknown');
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please try again shortly.' },
      {
        status: 429,
        headers: {
          ...corsHeaders,
          'Retry-After': String(rateLimit.retryAfterSeconds),
        },
      }
    );
  }

  try {
    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
      return NextResponse.json(
        { error: 'Payload too large' },
        { status: 413, headers: corsHeaders }
      );
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch {
      return NextResponse.json(
        { error: 'Malformed JSON payload' },
        { status: 400, headers: corsHeaders }
      );
    }

    const parsed = websiteLeadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: 'Invalid enquiry details',
          details: parsed.error.flatten().fieldErrors,
        },
        { status: 400, headers: corsHeaders }
      );
    }

    const data = parsed.data;

    // Honeypot triggered: respond cleanly without saving spam or firing Meta events
    if (data.website && data.website.trim().length > 0) {
      return NextResponse.json(
        { success: true, received: true },
        { status: 200, headers: corsHeaders }
      );
    }

    const userAgent = req.headers.get('user-agent')?.trim().slice(0, 300) || null;
    const destination = data.interested_destination || data.destination || null;
    const email = data.email && data.email.trim() !== '' ? data.email.trim().toLowerCase() : null;
    const eventSourceUrl =
      data.event_source_url && data.event_source_url.trim() !== ''
        ? data.event_source_url.trim()
        : null;
    const fbp = data.fbp?.trim() || null;
    const fbc = data.fbc?.trim() || null;

    const adminClient = createAdminClient();
    const nowIso = new Date().toISOString();

    // Check existing lead by normalized phone (never overwrite CRM status/qualification)
    const { data: existing, error: lookupError } = await adminClient
      .from('leads')
      .select(
        'id, email, interested_destination, travel_dates, number_of_travelers, estimated_budget, fbp, fbc, event_source_url, client_user_agent, client_ip_address'
      )
      .eq('phone', data.phone)
      .maybeSingle();

    if (lookupError) {
      throw new Error(`Database lookup failed: ${lookupError.message}`);
    }

    if (existing) {
      const updates: Record<string, unknown> = {
        last_contact_date: nowIso,
        updated_at: nowIso,
      };
      if (!existing.email && email) updates.email = email;
      if (!existing.interested_destination && destination) updates.interested_destination = destination;
      if (!existing.travel_dates && data.travel_dates) updates.travel_dates = data.travel_dates;
      if (!existing.number_of_travelers && data.number_of_travelers) {
        updates.number_of_travelers = data.number_of_travelers;
      }
      if (!existing.estimated_budget && data.estimated_budget !== undefined && data.estimated_budget !== null) {
        updates.estimated_budget = data.estimated_budget;
      }
      if (!existing.fbp && fbp) updates.fbp = fbp;
      if (!existing.fbc && fbc) updates.fbc = fbc;
      if (!existing.event_source_url && eventSourceUrl) updates.event_source_url = eventSourceUrl;
      if (!existing.client_user_agent && userAgent) updates.client_user_agent = userAgent;
      if (!existing.client_ip_address && clientIp) updates.client_ip_address = clientIp;

      await adminClient.from('leads').update(updates).eq('id', existing.id);

      await adminClient.from('lead_activities').insert({
        lead_id: existing.id,
        activity_type: 'note_added',
        title: 'Repeat Website Enquiry Received',
        description: destination
          ? `Customer submitted another website enquiry for ${destination}.`
          : 'Customer submitted another website enquiry.',
        metadata: { source: 'website', event_source_url: eventSourceUrl },
      });

      // Ensure website Lead event is queued once per lead if not already in outbox
      const eventId = buildEventIdForWebsiteLead(String(existing.id), 'Lead');
      await adminClient
        .from('meta_capi_outbox')
        .upsert(
          {
            lead_id: existing.id,
            integration_type: 'website',
            event_name: 'Lead',
            event_time: Math.floor(Date.now() / 1000),
            event_id: eventId,
            status: 'pending',
          },
          { onConflict: 'event_id', ignoreDuplicates: true }
        );

      return NextResponse.json(
        {
          success: true,
          leadId: existing.id,
          duplicateFound: true,
          eventId,
          eventStatus: 'queued',
        },
        { status: 200, headers: corsHeaders }
      );
    }

    // Create new lead (strictly server-enforced NEW / UNQUALIFIED; never trust client status)
    // DB trigger trg_enqueue_meta_capi_outbox atomically inserts the website 'Lead' outbox event.
    const { data: created, error: insertError } = await adminClient
      .from('leads')
      .insert({
        name: data.name,
        phone: data.phone,
        email,
        lead_source: 'website',
        interested_destination: destination,
        travel_dates: data.travel_dates || null,
        number_of_travelers: data.number_of_travelers ?? null,
        estimated_budget: data.estimated_budget ?? null,
        lead_status: 'NEW',
        qualification_status: 'UNQUALIFIED',
        last_contact_date: nowIso,
        follow_up_completed: false,
        fbp,
        fbc,
        event_source_url: eventSourceUrl,
        client_user_agent: userAgent,
        client_ip_address: clientIp,
        is_archived: false,
      })
      .select('id')
      .single();

    if (insertError || !created) {
      throw new Error(`Database error saving website lead: ${insertError?.message || 'Unknown'}`);
    }

    await adminClient.from('lead_activities').insert({
      lead_id: created.id,
      activity_type: 'lead_created',
      title: 'New Website Enquiry',
      description: destination
        ? `Lead captured from website form for ${destination}.`
        : 'Lead captured from website enquiry form.',
      metadata: { source: 'website', event_source_url: eventSourceUrl },
    });

    const eventId = buildEventIdForWebsiteLead(String(created.id), 'Lead');

    return NextResponse.json(
      {
        success: true,
        leadId: created.id,
        duplicateFound: false,
        eventId,
        eventStatus: 'queued',
      },
      { status: 201, headers: corsHeaders }
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to process website enquiry';
    console.error('Website lead ingestion error:', message);
    return NextResponse.json(
      { error: 'Failed to save enquiry' },
      { status: 500, headers: corsHeaders }
    );
  }
}
