import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '../../../../lib/supabase/admin';
import { whatsappService } from '../../../../lib/services/whatsapp';
import { fetchMetaLeadDetails } from '../../../../lib/services/meta-crm-capi';

const MAX_WEBHOOK_BYTES = 1024 * 1024; // 1 MB

interface LeadgenChangeValue {
  leadgen_id?: string | number;
  page_id?: string | number;
  form_id?: string | number;
  ad_id?: string | number;
  created_time?: number;
}

interface MetaLeadWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string | number;
    changes?: Array<{
      field?: string;
      value?: LeadgenChangeValue;
    }>;
  }>;
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * GET /api/webhooks/meta-leads
 * Verifies Meta webhook subscription challenge for Facebook / Instagram Lead Ads.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');
  const expectedToken = process.env.META_LEAD_WEBHOOK_VERIFY_TOKEN;

  if (!expectedToken) {
    return NextResponse.json(
      { error: 'Server misconfiguration: META_LEAD_WEBHOOK_VERIFY_TOKEN is not set.' },
      { status: 500 }
    );
  }

  if (mode === 'subscribe' && token && challenge && timingSafeEquals(token, expectedToken)) {
    return new NextResponse(challenge, {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  return NextResponse.json({ error: 'Webhook verification challenge failed' }, { status: 403 });
}

/**
 * POST /api/webhooks/meta-leads
 * Receives Meta Lead Ads webhook notifications, verifies HMAC-SHA256 signature,
 * fetches lead submission details via Graph API, deduplicates, and persists to leads.
 * DB trigger trg_enqueue_meta_capi_outbox handles atomic CRM 'New Lead' enqueue.
 */
export async function POST(request: NextRequest) {
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret) {
    console.error('FATAL: META_APP_SECRET is not configured.');
    return NextResponse.json(
      { error: 'Server misconfiguration: META_APP_SECRET is required.' },
      { status: 500 }
    );
  }

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_WEBHOOK_BYTES) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }

  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_WEBHOOK_BYTES) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }

  // Always reject unsigned or invalid webhook requests
  const signatureHeader = request.headers.get('x-hub-signature-256');
  if (!signatureHeader) {
    return NextResponse.json(
      { error: 'Missing x-hub-signature-256 header.' },
      { status: 401 }
    );
  }

  const signatureValid = whatsappService.verifyWebhookSignature(rawBody, signatureHeader, appSecret);
  if (!signatureValid) {
    return NextResponse.json(
      { error: 'Invalid webhook signature.' },
      { status: 401 }
    );
  }

  let payload: MetaLeadWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as MetaLeadWebhookPayload;
  } catch {
    return NextResponse.json({ error: 'Malformed JSON payload' }, { status: 400 });
  }

  if (payload?.object !== 'page' || !Array.isArray(payload.entry)) {
    return NextResponse.json(
      { error: 'Invalid webhook payload: expected object="page" and entry array.' },
      { status: 400 }
    );
  }

  try {
    const adminClient = createAdminClient();
    let createdCount = 0;
    let updatedCount = 0;
    let duplicateIgnoredCount = 0;
    let ignoredChangesCount = 0;
    let skippedMissingContactCount = 0;

    for (const entry of payload.entry) {
      if (!Array.isArray(entry.changes)) continue;

      for (const change of entry.changes) {
        if (change.field !== 'leadgen' || !change.value) {
          ignoredChangesCount++;
          continue;
        }

        const leadgenId = change.value.leadgen_id ? String(change.value.leadgen_id).trim() : '';
        if (!leadgenId) {
          ignoredChangesCount++;
          continue;
        }

        const pageId = change.value.page_id
          ? String(change.value.page_id).trim()
          : entry.id
            ? String(entry.id).trim()
            : null;
        const formId = change.value.form_id ? String(change.value.form_id).trim() : null;
        const adId = change.value.ad_id ? String(change.value.ad_id).trim() : null;

        // Idempotency check using existing webhook_events table
        const { data: existingEvent, error: eventCheckErr } = await adminClient
          .from('webhook_events')
          .select('id, status')
          .eq('event_id', leadgenId)
          .maybeSingle();

        if (eventCheckErr) {
          throw new Error(`Database error checking webhook idempotency: ${eventCheckErr.message}`);
        }

        if (existingEvent && existingEvent.status === 'processed') {
          duplicateIgnoredCount++;
          continue;
        }

        // Also check if lead already exists by meta_lead_id
        const { data: existingByMetaId, error: metaLookupErr } = await adminClient
          .from('leads')
          .select('id')
          .eq('meta_lead_id', leadgenId)
          .maybeSingle();

        if (metaLookupErr) {
          throw new Error(`Database error checking meta_lead_id: ${metaLookupErr.message}`);
        }

        if (existingByMetaId) {
          await adminClient.from('webhook_events').upsert(
            {
              event_id: leadgenId,
              source: 'meta_leads',
              event_type: 'leadgen',
              payload: { leadgen_id: leadgenId, page_id: pageId, form_id: formId, ad_id: adId },
              status: 'duplicate_ignored',
              processed_at: new Date().toISOString(),
            },
            { onConflict: 'event_id' }
          );
          duplicateIgnoredCount++;
          continue;
        }

        // Fetch full form submission from Meta Graph API
        const fetchRes = await fetchMetaLeadDetails(leadgenId, {
          pageId,
          formId,
          adId,
        });

        if (!fetchRes.success || !fetchRes.lead) {
          // Record failure and return 500 so Meta retries the webhook delivery
          await adminClient.from('webhook_events').upsert(
            {
              event_id: leadgenId,
              source: 'meta_leads',
              event_type: 'leadgen',
              payload: { leadgen_id: leadgenId, page_id: pageId, form_id: formId, ad_id: adId },
              status: 'failed',
              error_message: fetchRes.error || 'Failed to fetch lead details from Meta Graph API',
              processed_at: new Date().toISOString(),
            },
            { onConflict: 'event_id' }
          );
          throw new Error(fetchRes.error || 'Failed to fetch lead details from Meta Graph API');
        }

        const metaLead = fetchRes.lead;
        if (!metaLead.phone && !metaLead.email) {
          await adminClient.from('webhook_events').upsert(
            {
              event_id: leadgenId,
              source: 'meta_leads',
              event_type: 'leadgen',
              payload: {
                leadgen_id: leadgenId,
                page_id: pageId,
                form_id: metaLead.meta_form_id,
                meta_platform: metaLead.meta_platform,
              },
              status: 'failed',
              error_message: 'Lead submission missing both phone and email.',
              processed_at: new Date().toISOString(),
            },
            { onConflict: 'event_id' }
          );
          skippedMissingContactCount++;
          continue;
        }

        // Deduplicate by normalized phone if available
        let existingByPhone: Record<string, unknown> | null = null;
        if (metaLead.phone) {
          const { data: phoneMatch, error: phoneErr } = await adminClient
            .from('leads')
            .select(
              'id, meta_lead_id, email, interested_destination, travel_dates, number_of_travelers, estimated_budget'
            )
            .eq('phone', metaLead.phone)
            .maybeSingle();

          if (phoneErr) {
            throw new Error(`Database error checking duplicate phone: ${phoneErr.message}`);
          }
          existingByPhone = phoneMatch;
        }

        const nowIso = new Date().toISOString();

        if (existingByPhone) {
          const updates: Record<string, unknown> = {
            last_contact_date: nowIso,
            updated_at: nowIso,
          };

          if (!existingByPhone.meta_lead_id) {
            updates.meta_lead_id = metaLead.meta_lead_id;
            updates.meta_lead_created_at = metaLead.meta_lead_created_at || nowIso;
            updates.meta_page_id = metaLead.meta_page_id;
            updates.meta_form_id = metaLead.meta_form_id;
            updates.meta_ad_id = metaLead.meta_ad_id;
            updates.meta_platform = metaLead.meta_platform;
          }

          if (!existingByPhone.email && metaLead.email) updates.email = metaLead.email;
          if (!existingByPhone.interested_destination && metaLead.interested_destination) {
            updates.interested_destination = metaLead.interested_destination;
          }
          if (!existingByPhone.travel_dates && metaLead.travel_dates) {
            updates.travel_dates = metaLead.travel_dates;
          }
          if (!existingByPhone.number_of_travelers && metaLead.number_of_travelers) {
            updates.number_of_travelers = metaLead.number_of_travelers;
          }
          if (!existingByPhone.estimated_budget && metaLead.estimated_budget !== null) {
            updates.estimated_budget = metaLead.estimated_budget;
          }

          const { error: updErr } = await adminClient
            .from('leads')
            .update(updates)
            .eq('id', existingByPhone.id);

          if (updErr) {
            throw new Error(`Database error updating existing lead: ${updErr.message}`);
          }

          await adminClient.from('lead_activities').insert({
            lead_id: existingByPhone.id,
            activity_type: 'note_added',
            title: 'Meta Instant Form Submitted',
            description: `Attached Meta Lead Ads submission (${metaLead.meta_platform}).`,
            metadata: {
              meta_lead_id: metaLead.meta_lead_id,
              meta_form_id: metaLead.meta_form_id,
              meta_platform: metaLead.meta_platform,
            },
          });

          updatedCount++;
        } else {
          const { data: created, error: insertErr } = await adminClient
            .from('leads')
            .insert({
              name: metaLead.name,
              phone: metaLead.phone,
              email: metaLead.email,
              lead_source: metaLead.lead_source,
              interested_destination: metaLead.interested_destination,
              travel_dates: metaLead.travel_dates,
              number_of_travelers: metaLead.number_of_travelers,
              estimated_budget: metaLead.estimated_budget,
              lead_status: 'NEW',
              qualification_status: 'UNQUALIFIED',
              last_contact_date: nowIso,
              follow_up_completed: false,
              meta_lead_id: metaLead.meta_lead_id,
              meta_lead_created_at: metaLead.meta_lead_created_at || nowIso,
              meta_page_id: metaLead.meta_page_id,
              meta_form_id: metaLead.meta_form_id,
              meta_ad_id: metaLead.meta_ad_id,
              meta_platform: metaLead.meta_platform,
              is_archived: false,
            })
            .select('id')
            .single();

          if (insertErr || !created) {
            // Handle concurrent duplicate meta_lead_id cleanly
            if (insertErr?.code === '23505') {
              duplicateIgnoredCount++;
              continue;
            }
            throw new Error(`Database error inserting Meta lead: ${insertErr?.message || 'Unknown'}`);
          }

          await adminClient.from('lead_activities').insert({
            lead_id: created.id,
            activity_type: 'lead_created',
            title: `New ${metaLead.meta_platform === 'instagram' ? 'Instagram' : 'Facebook'} Instant Form Lead`,
            description: `Lead ingested from Meta Lead Ads (placement: ${metaLead.meta_platform}).`,
            metadata: {
              meta_lead_id: metaLead.meta_lead_id,
              meta_form_id: metaLead.meta_form_id,
              meta_platform: metaLead.meta_platform,
            },
          });

          createdCount++;
        }

        await adminClient.from('webhook_events').upsert(
          {
            event_id: leadgenId,
            source: 'meta_leads',
            event_type: 'leadgen',
            payload: {
              leadgen_id: leadgenId,
              page_id: metaLead.meta_page_id,
              form_id: metaLead.meta_form_id,
              ad_id: metaLead.meta_ad_id,
              meta_platform: metaLead.meta_platform,
            },
            status: 'processed',
            error_message: null,
            processed_at: nowIso,
          },
          { onConflict: 'event_id' }
        );
      }
    }

    return NextResponse.json(
      {
        success: true,
        processed: {
          created: createdCount,
          updated: updatedCount,
          duplicatesIgnored: duplicateIgnoredCount,
          ignoredChanges: ignoredChangesCount,
          skippedMissingContact: skippedMissingContactCount,
        },
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Meta leads webhook processing failure';
    console.error('Meta leads webhook error:', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
