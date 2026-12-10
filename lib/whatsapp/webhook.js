// lib/whatsapp/webhook.js — what POST /api/whatsapp/webhook does, minus the Next.js wiring.
//   1. HMAC check over the RAW body (wrong → 401, nothing stored)
//   2. parse; store each message ONCE + schedule it (commerce_wa_record_inbound, one DB transaction)
//   3. rekeys (Meta system messages) and delivery statuses
//   4. 200 → Meta stops retrying. Any DB failure → 500 → Meta retries later; storage is idempotent,
//      so a retry can never create a second message, turn or reply.
// The reply itself is produced AFTER the response (route uses Next.js after()), never inline.

import { verifyMetaSignature } from './signature.js';
import { parseWebhook } from './parse.js';

export async function handleWebhookPost({ rawBody, signatureHeader, config, rpc }) {
  if (!verifyMetaSignature(rawBody, signatureHeader, config.appSecret)) {
    return { status: 401, body: { error: 'Invalid signature' } };
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(rawBody).toString('utf8')); }
  catch { return { status: 400, body: { error: 'Bad JSON' } }; }

  const parsed = parseWebhook(payload);
  const counts = { stored: 0, duplicates: 0, ignored: parsed.skipped, statuses: 0, rekeys: 0 };
  const conversationIds = [];
  try {
    // Rekeys first, so a message in the same delivery from the new id lands on the same customer.
    for (const k of parsed.rekeys) {
      await rpc('commerce_wa_rekey_identity', {
        p_phone_number_id: k.phoneNumberId, p_previous_user_id: k.previousUserId, p_user_id: k.userId, p_wa_id: k.waId,
      });
      counts.rekeys++;
    }
    const stored = await Promise.all(parsed.inbound.map((m) => rpc('commerce_wa_record_inbound', {
      p_phone_number_id: m.phoneNumberId, p_user_id: m.userId, p_wa_id: m.waId, p_wa_message_id: m.messageId,
      p_wa_timestamp: m.timestamp, p_kind: m.kind, p_body: m.body, p_reply_id: m.replyId, p_media_id: m.mediaId,
      p_profile_name: m.profileName,
    })));
    for (const r of stored) {
      if (!r?.ok) { counts.ignored++; continue; }          // unknown business number / invalid sender
      if (r.is_new) {
        counts.stored++;
        if (r.needs_turn !== false && r.mode === 'bot_active') conversationIds.push(r.conversation_id);
      } else counts.duplicates++;
    }
    await Promise.all(parsed.statuses.map((s) => rpc('commerce_wa_outbound_status', {
      p_provider_message_id: s.providerMessageId, p_status: s.status,
    })));
    counts.statuses = parsed.statuses.length;
  } catch (err) {
    console.error('[whatsapp.webhook] storage failed:', err.message);
    return { status: 500, body: { error: 'Temporary failure' } };
  }
  return { status: 200, body: { received: true, ...counts }, conversationIds: [...new Set(conversationIds)] };
}
