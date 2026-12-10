// lib/whatsapp/graph.js — send ONE message through the WhatsApp Cloud API and classify the result.
//
//   sent       Meta accepted it and returned a message id.
//   not_sent   Meta definitely did NOT accept it but says "try later" (rate limits) → DB re-queues with back-off.
//   failed     Meta definitely refused it (bad recipient, outside 24h window, …) → owner task.
//   uncertain  We don't know (timeout, network error, 5xx, 200 without an id) → never resent automatically.
//
// Logs carry the HTTP status and Meta's numeric error code only — never the token, the recipient or the text.

// 8 s: Meta normally answers in well under a second. Keeps one turn + one send inside the worker's
// 50 s budget even when every call hits its timeout (see worker.js).
export const SEND_TIMEOUT_MS = 8000;

// Meta error codes that mean "throttled, nothing was sent".
const RETRY_LATER = new Set([4, 80007, 130429, 131048, 131056]);

export async function sendWhatsAppMessage({ config, phoneNumberId, to, recipient, message,
                                            fetchImpl = fetch, timeoutMs = SEND_TIMEOUT_MS }) {
  if (phoneNumberId !== config.phoneNumberId) {
    return { outcome: 'failed', error: 'sender_number_not_configured' };   // fail closed: only our own number
  }
  if (!to && !recipient) return { outcome: 'failed', error: 'no_recipient' };
  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    // Phone when Meta shared it (works on every API version); otherwise the business-scoped user id.
    ...(to ? { to } : { recipient }),
    ...message,
  };
  let res;
  try {
    res = await fetchImpl(`https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { outcome: 'uncertain', error: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'network_error' };
  }
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  if (res.status >= 200 && res.status < 300) {
    const id = json?.messages?.[0]?.id;
    return typeof id === 'string' && id ? { outcome: 'sent', providerMessageId: id }
                                        : { outcome: 'uncertain', error: 'accepted_without_id' };
  }
  const code = Number(json?.error?.code);
  const error = `http_${res.status}${Number.isFinite(code) ? `_code_${code}` : ''}`;
  if (res.status === 429 || RETRY_LATER.has(code)) return { outcome: 'not_sent', error };
  if (res.status >= 500) return { outcome: 'uncertain', error };
  return { outcome: 'failed', error };
}
