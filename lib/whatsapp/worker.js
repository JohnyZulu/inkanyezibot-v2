// lib/whatsapp/worker.js — the WhatsApp worker: answers due conversations and sends the outbox.
// Separate from the Milestone 1 commerce worker (own route, own schedule) so payments always keep
// their guaranteed turn there (Codex Task 06).
//
// Whole-unit time budgets (same rule as M1 review 03): a unit of work starts only if its WORST case
// — every DB call at its 8 s timeout, the Graph call at its 10 s timeout — still fits before the
// deadline. So the route always answers inside maxDuration, however slow Supabase or Meta are.
//
//   turn unit : claim_turn + turn_messages + complete_turn (or release_turn)    3 × 8 s  (+1 s margin)
//   send unit : claim_outbound(1) + Graph send + outbound_result                3 × 8 s  (+1 s margin)
//
// Fairness: turns and sends strictly alternate, so even when every call hits its timeout one turn
// AND one send fit in the 50 s budget (25 s + 25 s) — neither can starve the other.
// Leases are longer than the work after the claim, so a live unit never loses its lease mid-way:
//   turn lease 60 s  >  messages + complete = 16 s;   send claim 30 s  >  send + result = 16 s.

import { echoReplies } from './echo.js';
import { renderOutbound } from './render.js';
import { sendWhatsAppMessage, SEND_TIMEOUT_MS } from './graph.js';

export const DB_TIMEOUT_MS = 8000;
export const TURN_STEP_MS = 3 * DB_TIMEOUT_MS + 1000;
export const SEND_STEP_MS = 2 * DB_TIMEOUT_MS + SEND_TIMEOUT_MS + 1000;
export const TURN_LEASE_SECONDS = 60;
export const SEND_CLAIM_SECONDS = 30;
export const MAX_CONCURRENT_TURNS = 3;

// One turn. Returns null when nothing was claimable, else a small summary (no message content).
export async function runOneTurn({ rpc, conversationId = null, replyFn = echoReplies }) {
  const claim = await rpc('commerce_wa_claim_turn', {
    p_conversation_id: conversationId, p_lease_seconds: TURN_LEASE_SECONDS, p_max_concurrent: MAX_CONCURRENT_TURNS,
  });
  if (!claim?.claimed) return null;
  const ids = { p_turn_id: claim.turn_id, p_lease_token: claim.lease_token };
  try {
    const got = await rpc('commerce_wa_turn_messages', ids);
    if (!got?.ok) return { turn: claim.turn_id, outcome: got?.code || 'messages_failed' };
    const replies = replyFn(claim.kind, got.messages || []);
    const done = await rpc('commerce_wa_complete_turn', {
      ...ids, p_replies: replies, p_outcome: replies.length ? 'replied' : 'stored_only',
    });
    return { turn: claim.turn_id, kind: claim.kind, outcome: done?.ok ? (done.replayed ? 'replayed' : 'committed') : done?.code };
  } catch (err) {
    // Hand the messages back for the next attempt (bounded by max_turn_attempts in the DB).
    try { await rpc('commerce_wa_release_turn', { ...ids, p_error: 'worker_error' }); } catch { /* lease will expire */ }
    return { turn: claim.turn_id, outcome: 'released', error: err.message };
  }
}

// One outbound message. Returns null when nothing was due.
export async function sendOne({ rpc, config, fetchImpl }) {
  const rows = await rpc('commerce_wa_claim_outbound', { p_limit: 1, p_claim_seconds: SEND_CLAIM_SECONDS });
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return null;
  let result;
  try {
    const message = renderOutbound(row.payload);
    result = await sendWhatsAppMessage({ config, phoneNumberId: row.phone_number_id, to: row.to, recipient: row.recipient,
                                         message, fetchImpl });
  } catch (err) {
    result = { outcome: 'failed', error: 'render_error' };     // our bug, not Meta's: nothing was sent
  }
  const r = await rpc('commerce_wa_outbound_result', {
    p_id: row.id, p_claim_token: row.claim_token, p_outcome: result.outcome,
    p_provider_message_id: result.providerMessageId || null, p_error: result.error || null,
  });
  return { id: row.id, purpose: row.purpose, outcome: result.outcome, error: result.error || null, recorded: !!r?.ok };
}

// Alternate turns and sends until both are idle or the next unit wouldn't fit.
// conversationIds: conversations to try first (the webhook passes the ones it just stored).
export async function runWhatsAppWorker({ rpc, config, fetchImpl = fetch, deadline, now = Date.now,
                                          conversationIds = [], maxTurns = 20, maxSends = 30, replyFn = echoReplies }) {
  const turns = [];
  const sends = [];
  const hints = [...new Set(conversationIds)].filter(Boolean);
  let turnsDue = true;
  let sendsDue = true;
  // Webhook runs (with hints) answer first; scheduled runs drain already-decided replies first.
  let next = hints.length ? 'turn' : 'send';

  async function tryTurn() {
    if (turns.length >= maxTurns || now() + TURN_STEP_MS > deadline) { turnsDue = false; return; }
    const hint = hints.length ? hints.shift() : null;
    const t = await runOneTurn({ rpc, conversationId: hint, replyFn });
    if (t) { turns.push(t); sendsDue = true; }   // a committed turn may have queued a reply
    else if (hint === null) turnsDue = false;     // nothing due anywhere (or the concurrency cap is reached)
  }
  async function trySend() {
    if (sends.length >= maxSends || now() + SEND_STEP_MS > deadline) { sendsDue = false; return; }
    const s = await sendOne({ rpc, config, fetchImpl });
    if (s) sends.push(s); else sendsDue = false;
  }

  while (turnsDue || sendsDue) {
    if (next === 'turn') { if (turnsDue) await tryTurn(); next = 'send'; }
    else { if (sendsDue) await trySend(); next = 'turn'; }
  }
  return { turns, sends };
}
