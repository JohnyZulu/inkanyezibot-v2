// lib/whatsapp/config.js — WhatsApp Cloud API settings from Vercel env vars. Fails closed.
// Values are secrets (token, app secret, verify token): never log them, never send them to the browser.

export class WhatsAppConfigError extends Error {}

export function whatsappConfig(env = process.env) {
  const get = (name) => {
    const v = env[name];
    if (!v || !String(v).trim()) throw new WhatsAppConfigError(`Missing env var: ${name}`);
    return String(v).trim();
  };
  const graphVersion = (env.WHATSAPP_GRAPH_VERSION || 'v25.0').trim();
  if (!/^v\d{2}\.\d$/.test(graphVersion)) throw new WhatsAppConfigError('WHATSAPP_GRAPH_VERSION must look like v25.0');
  return {
    accessToken: get('WHATSAPP_ACCESS_TOKEN'),
    appSecret: get('WHATSAPP_APP_SECRET'),
    verifyToken: get('WHATSAPP_VERIFY_TOKEN'),
    phoneNumberId: get('WHATSAPP_PHONE_NUMBER_ID'),   // the ONLY business number this deployment may send from
    graphVersion,
  };
}
