import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '../../../../lib/supabase/admin';
import { processMetaCapiOutboxBatch } from '../../../../lib/services/meta-crm-capi';

function verifyCronSecret(authHeader: string | null, expectedSecret: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }

  const provided = authHeader.slice(7).trim();
  const bufProvided = Buffer.from(provided, 'utf8');
  const bufExpected = Buffer.from(expectedSecret, 'utf8');
  if (bufProvided.length !== bufExpected.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufProvided, bufExpected);
}

/**
 * GET /api/cron/meta-capi
 * Background worker endpoint that claims pending/retry/stale outbox events
 * atomically and delivers them to Meta Conversions API.
 * Authenticated via Authorization: Bearer <CRON_SECRET>.
 */
export async function GET(request: NextRequest) {
  // Access request headers first so Next.js 16 treats this route as dynamic immediately
  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization');

  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    console.error('FATAL: CRON_SECRET is not configured.');
    return NextResponse.json(
      { error: 'Server misconfiguration: CRON_SECRET is required.' },
      { status: 500 }
    );
  }

  if (!verifyCronSecret(authHeader, cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const adminClient = createAdminClient();
    const workerId = `cron_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const summary = await processMetaCapiOutboxBatch(adminClient, {
      batchSize: 20,
      workerId,
      lockTimeoutSeconds: 300,
    });

    return NextResponse.json({
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Meta CAPI worker execution failed';
    console.error('Meta CAPI cron worker error:', message);
    return NextResponse.json({ error: 'Worker execution failed' }, { status: 500 });
  }
}
