// app/api/whatsapp/worker/route.js — the WhatsApp worker (answers due conversations, sends the outbox).
// Callers: Supabase pg_cron every minute, only when there is WhatsApp work (supabase/008, Bearer CRON_SECRET),
// or the signed-in owner. Deliberately separate from /api/commerce/cron (payments keep their own turn).

import { NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { rpc } from '@/lib/commerce/db';
import { commerceConfig } from '@/lib/commerce/config';
import { requireOwner } from '@/lib/commerce/owner';
import { whatsappConfig } from '@/lib/whatsapp/config';
import { runWhatsAppWorker } from '@/lib/whatsapp/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const WORK_BUDGET_MS = 50000;

function bearerMatches(req, secret) {
  if (!secret) return false;
  const got = Buffer.from(req.headers.get('authorization') || '', 'utf8');
  const want = Buffer.from(`Bearer ${secret}`, 'utf8');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

async function run(req) {
  const started = Date.now();
  try {
    let actor = 'cron';
    if (!bearerMatches(req, commerceConfig().cronSecret)) {
      const owner = await requireOwner();
      if (!owner.ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      actor = 'owner';
    }
    const w = await runWhatsAppWorker({ rpc, config: whatsappConfig(), deadline: started + WORK_BUDGET_MS });
    const summary = { turns: w.turns.length, sends: w.sends.length, ms: Date.now() - started };
    console.log('[whatsapp.worker]', actor, summary);
    return NextResponse.json({ ok: true, ...summary,
      outcomes: w.sends.map((s) => s.outcome), turnOutcomes: w.turns.map((t) => t.outcome) });
  } catch (err) {
    console.error('[whatsapp.worker]', err.message);
    return NextResponse.json({ error: 'Worker failed' }, { status: 500 });
  }
}

export const GET = run;
export const POST = run;
