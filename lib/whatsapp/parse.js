// lib/whatsapp/parse.js — turn Meta's webhook JSON into plain records for the database.
// Pure function: no I/O. Everything in the payload is untrusted customer data; we only copy the
// fields the database needs (POPIA: no locations, no shared contacts' details).
//
// Identity: Meta sends a business-scoped user id (BSUID) for every sender (`from_user_id`, also
// contacts[].user_id). The phone number (`from`, contacts[].wa_id) may be left out for users with
// a WhatsApp username. We pass both; the database keys on the BSUID.

const MEDIA = new Set(['image', 'audio', 'video', 'document', 'sticker']);
const STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);

function isoFromUnix(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

function str(v, max = 4096) {
  return typeof v === 'string' && v.length ? v.slice(0, max) : null;
}

export function parseMessage(m) {
  const type = typeof m?.type === 'string' ? m.type : 'unsupported';
  let kind = 'unsupported', body = null, replyId = null, mediaId = null;
  if (type === 'text') { kind = 'text'; body = str(m.text?.body); }
  else if (type === 'button') { kind = 'button'; body = str(m.button?.text, 200); replyId = str(m.button?.payload, 200); }
  else if (type === 'interactive') {
    kind = 'interactive';
    const r = m.interactive?.button_reply || m.interactive?.list_reply;
    if (r) { replyId = str(r.id, 200); body = str(r.title, 200); }
  }
  else if (MEDIA.has(type)) { kind = type; mediaId = str(m[type]?.id, 200); body = str(m[type]?.caption, 1024); }
  else if (type === 'reaction') { kind = 'reaction'; body = str(m.reaction?.emoji, 16); }
  else if (type === 'location' || type === 'contacts') { kind = type; }          // content deliberately not stored
  return { kind, body, replyId, mediaId };
}

export function parseWebhook(payload) {
  const out = { inbound: [], statuses: [], rekeys: [], skipped: 0 };
  if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) {
    out.skipped++;
    return out;
  }
  for (const entry of payload.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field !== 'messages') { out.skipped++; continue; }
      const v = change.value || {};
      const phoneNumberId = str(v.metadata?.phone_number_id, 40);
      if (!phoneNumberId) { out.skipped++; continue; }
      const contacts = Array.isArray(v.contacts) ? v.contacts : [];
      const contactFor = (m) => contacts.find((c) => (m.from_user_id && c.user_id === m.from_user_id) ||
                                                     (m.from && c.wa_id === m.from)) || (contacts.length === 1 ? contacts[0] : null);

      for (const m of Array.isArray(v.messages) ? v.messages : []) {
        if (m?.type === 'system') {
          const s = m.system || {};
          if ((s.type === 'user_changed_user_id' || s.type === 'user_changed_number') && s.user_id && s.previous_user_id) {
            out.rekeys.push({ phoneNumberId, previousUserId: str(s.previous_user_id, 160), userId: str(s.user_id, 160),
                              waId: s.type === 'user_changed_number' ? str(s.wa_id, 20) : null });
          } else out.skipped++;
          continue;
        }
        const c = contactFor(m || {});
        const userId = str(m?.from_user_id, 160) || str(c?.user_id, 160);
        const waId = str(m?.from, 20) || str(c?.wa_id, 20);
        const timestamp = isoFromUnix(m?.timestamp);
        const messageId = str(m?.id, 200);
        if ((!userId && !waId) || !messageId || !timestamp) { out.skipped++; continue; }
        out.inbound.push({ phoneNumberId, userId, waId, messageId, timestamp, ...parseMessage(m),
                           profileName: str(c?.profile?.name, 80) });
      }
      for (const s of Array.isArray(v.statuses) ? v.statuses : []) {
        if (STATUSES.has(s?.status) && str(s?.id, 200)) out.statuses.push({ providerMessageId: s.id, status: s.status });
        else out.skipped++;
      }
    }
  }
  return out;
}
