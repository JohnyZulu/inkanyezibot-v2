// lib/whatsapp/signature.js — is this request really from Meta?
// Meta signs every webhook POST: header X-Hub-Signature-256: "sha256=<hex HMAC-SHA256 of the RAW body,
// keyed with the App Secret>". We compare in constant time over the exact bytes received.

import crypto from 'node:crypto';

export function verifyMetaSignature(rawBody, header, appSecret) {
  if (!appSecret) throw new Error('App secret not configured');
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const got = header.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(got)) return false;
  const want = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(want, 'hex'));
}

// GET handshake when the webhook URL is saved in Meta's dashboard.
// Returns the challenge only if the verify token matches (constant time).
export function verifyHandshake(params, verifyToken) {
  const mode = params.get('hub.mode');
  const token = params.get('hub.verify_token') || '';
  const challenge = params.get('hub.challenge') || '';
  if (mode !== 'subscribe' || !verifyToken) return { ok: false };
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(verifyToken, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false };
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(challenge)) return { ok: false };   // echo back only a plain token
  return { ok: true, challenge };
}
