// lib/whatsapp/render.js — outbox payload → the WhatsApp message we send.
// Amounts, order numbers, links and states come ONLY from the payload the database rendered from
// its own records (005 complete_turn / paid trigger). Nothing here is model-written except
// {type:'text'} replies, which in 2c+ pass the grounding check before they reach the outbox.

const TZ = 'Africa/Johannesburg';

export function formatZar(cents) {
  const n = Number(cents);
  if (!Number.isSafeInteger(n)) throw new Error('Invalid amount');
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const rands = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${sign}R${rands}.${String(abs % 100).padStart(2, '0')}`;
}

function money(cents, currency) {
  if (currency && currency !== 'ZAR') throw new Error('Only ZAR is supported');
  return formatZar(cents);
}

function timeOfDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-ZA', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}

const STATUS_LABEL = {
  awaiting_payment: 'waiting for payment',
  confirmed: 'paid',
  cancelled: 'cancelled',
  completed: 'completed',
};
const FULFIL_LABEL = { packed: 'packed', handed_to_courier: 'with the courier', on_hold: 'being checked by our team' };

export const HANDOFF_TEXT = 'A member of the Izulu & Co team will reply here as soon as possible.';
export const RESTING_TEXT = 'Our assistant is resting — a member of the Izulu & Co team will reply here as soon as possible.';

function text(body, previewUrl = false) {
  const b = String(body || '').trim();
  if (!b) throw new Error('Empty message');
  return { type: 'text', text: { body: b.slice(0, 4096), preview_url: previewUrl } };
}

export function renderOutbound(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('Missing payload');
  if (payload.type === 'text') return text(payload.text);
  if (payload.type !== 'template') throw new Error('Unknown payload type');

  switch (payload.template) {
    case 'checkout_link': {
      if (typeof payload.url !== 'string' || !payload.url.startsWith('https://')) throw new Error('Missing checkout URL');
      const until = payload.hold_expires_at ? timeOfDay(payload.hold_expires_at) : null;
      return text([
        `Your order ${payload.order_number} — total ${money(payload.total_cents, payload.currency)}.`,
        `Pay securely with Paystack: ${payload.url}`,
        until ? `We're holding your items until ${until}.` : null,
      ].filter(Boolean).join('\n'), true);
    }
    case 'paid_confirmation': {
      const amount = money(payload.total_cents, payload.currency);
      return text(payload.on_hold
        ? `Payment received for order ${payload.order_number} (${amount}). We're double-checking stock — a member of the Izulu & Co team will contact you here shortly.`
        : `Ngiyabonga! Payment received — order ${payload.order_number} (${amount}) is confirmed. We'll let you know here when it's on its way.`);
    }
    case 'order_status': {
      const orders = Array.isArray(payload.orders) ? payload.orders : [];
      if (orders.length === 0) {
        return text("I couldn't find that order for this WhatsApp number. If you ordered another way, ask for a person and our team will check.");
      }
      return text(orders.slice(0, 5).map((o) => {
        const f = o.status === 'confirmed' && FULFIL_LABEL[o.fulfilment_status] ? FULFIL_LABEL[o.fulfilment_status] : null;
        return `${o.order_number}: ${f || STATUS_LABEL[o.status] || 'in progress'} · ${money(o.total_cents, o.currency)}`;
      }).join('\n'));
    }
    case 'handoff_notice': return text(HANDOFF_TEXT);
    case 'resting_notice': return text(RESTING_TEXT);
    default: throw new Error('Unknown template');
  }
}
