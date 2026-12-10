// app/api/whatsapp/webhook/route.js — Meta (WhatsApp Cloud API) → us. Public URL; trust = signature only.
//   GET  : one-time handshake when the URL is saved in Meta's dashboard (verify token must match).
//   POST : verify X-Hub-Signature-256 → store each message once → 200 within ~2 s.
//          The reply is produced after the response (after()); the 1-minute WhatsApp worker
//          (supabase/008) is the fallback if this instance stops early.

import { NextResponse, after } from 'next/server';
import { rpc } from '@/lib/commerce/db';
import { whatsappConfig } from '@/lib/whatsapp/config';
import { verifyHandshake } from '@/lib/whatsapp/signature';
import { handleWebhookPost } from '@/lib/whatsapp/webhook';
import { runWhatsAppWorker } from '@/lib/whatsapp/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const WORK_BUDGET_MS = 50000;   // the after() work finishes by here; maxDuration is 60 s

export async function GET(req) {
  let cfg;
  try { cfg = whatsappConfig(); } catch (err) {
    console.error('[whatsapp.webhook] config:', err.message);
    return new NextResponse('Server not configured', { status: 500 });
  }
  const r = verifyHandshake(new URL(req.url).searchParams, cfg.verifyToken);
  if (!r.ok) return new NextResponse('Forbidden', { status: 403 });
  return new NextResponse(r.challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

export async function POST(req) {
  const started = Date.now();
  let cfg;
  try { cfg = whatsappConfig(); } catch (err) {
    console.error('[whatsapp.webhook] config:', err.message);
    return NextResponse.json({ error: 'Server not configured' }, { status: 500 });
  }
  const rawBody = Buffer.from(await req.arrayBuffer());       // exact bytes Meta signed
  const r = await handleWebhookPost({ rawBody, signatureHeader: req.headers.get('x-hub-signature-256'), config: cfg, rpc });
  if (r.status === 401) console.warn('[whatsapp.webhook] rejected: bad signature');
  if (r.status === 200) {
    console.log('[whatsapp.webhook]', { ...r.body, ms: Date.now() - started });
    if (r.conversationIds?.length) {
      after(() => runWhatsAppWorker({ rpc, config: cfg, deadline: started + WORK_BUDGET_MS, conversationIds: r.conversationIds })
        .then((w) => console.log('[whatsapp.after]', { turns: w.turns.length, sends: w.sends.length, ms: Date.now() - started }))
        .catch((e) => console.error('[whatsapp.after]', e.message)));
    }
  }
  return NextResponse.json(r.body, { status: r.status });
}
