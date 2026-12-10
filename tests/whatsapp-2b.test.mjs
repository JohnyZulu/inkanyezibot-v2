// Milestone 2 step 2b — WhatsApp adapter tests. No npm dependencies.
//
//   node --test tests/whatsapp-2b.test.mjs
//
// Part 1 (always): signature, handshake, parser, renderer, Graph sender outcomes, echo, worker time budget.
// Part 2 (end to end, REAL PostgreSQL 16): the real webhook handler and worker against 001/005/007 with a
// fake Meta Graph server. Runs when psql can reach a server:
//   local    : PGHOST/PGPORT/PGUSER env (default socket)            e.g. PGHOST=/tmp PGPORT=5433
//   docker   : WA2B_CONTAINER=<pg16 container name>
// Creates a scratch database and drops it afterwards. Never touches Supabase, Meta or Paystack.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { describe, before, after } from 'node:test';

import { verifyMetaSignature, verifyHandshake } from '../lib/whatsapp/signature.js';
import { parseWebhook } from '../lib/whatsapp/parse.js';
import { renderOutbound, formatZar } from '../lib/whatsapp/render.js';
import { sendWhatsAppMessage } from '../lib/whatsapp/graph.js';
import { echoReplies } from '../lib/whatsapp/echo.js';
import { runWhatsAppWorker, TURN_STEP_MS, SEND_STEP_MS } from '../lib/whatsapp/worker.js';
import { handleWebhookPost } from '../lib/whatsapp/webhook.js';
import { whatsappConfig } from '../lib/whatsapp/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'test-app-secret-not-real';
const PNID = '1384792444725788';           // Meta test number id (not a secret)
const CFG = { accessToken: 'test-token', appSecret: SECRET, verifyToken: 'verify-me', phoneNumberId: PNID, graphVersion: 'v25.0' };

const sign = (raw, secret = SECRET) => 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');

function delivery({ messages = [], statuses = [], contacts, pnid = PNID }) {
  return { object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15551410555', phone_number_id: pnid },
    ...(contacts ? { contacts } : {}), ...(messages.length ? { messages } : {}), ...(statuses.length ? { statuses } : {}),
  } }] }] };
}
const ts = () => String(Math.floor(Date.now() / 1000));
const textMsg = (id, { from, userId, body = 'hello' }) => ({
  ...(from ? { from } : {}), ...(userId ? { from_user_id: userId } : {}), id, timestamp: ts(), type: 'text', text: { body } });

// ── Part 1: units ──────────────────────────────────────────────────────────
describe('signature + handshake', () => {
  const raw = Buffer.from(JSON.stringify({ a: 'ü😀' }));
  test('valid signature over the raw bytes', () => assert.equal(verifyMetaSignature(raw, sign(raw), SECRET), true));
  test('wrong secret / modified body / missing / malformed header are rejected', () => {
    assert.equal(verifyMetaSignature(raw, sign(raw, 'other'), SECRET), false);
    assert.equal(verifyMetaSignature(Buffer.from(raw.toString() + ' '), sign(raw), SECRET), false);
    assert.equal(verifyMetaSignature(raw, null, SECRET), false);
    assert.equal(verifyMetaSignature(raw, 'sha256=zz', SECRET), false);
    assert.equal(verifyMetaSignature(raw, sign(raw).replace('sha256=', 'sha1='), SECRET), false);
  });
  test('missing app secret fails closed', () => assert.throws(() => verifyMetaSignature(raw, sign(raw), '')));
  test('handshake: only subscribe + exact token, plain challenge echoed', () => {
    const p = (o) => new URLSearchParams(o);
    assert.deepEqual(verifyHandshake(p({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '1158201444' }), 'verify-me'),
                     { ok: true, challenge: '1158201444' });
    assert.equal(verifyHandshake(p({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-mE', 'hub.challenge': '1' }), 'verify-me').ok, false);
    assert.equal(verifyHandshake(p({ 'hub.mode': 'unsubscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '1' }), 'verify-me').ok, false);
    assert.equal(verifyHandshake(p({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '<script>' }), 'verify-me').ok, false);
  });
  test('config fails closed and validates the Graph version', () => {
    assert.throws(() => whatsappConfig({}), /WHATSAPP_ACCESS_TOKEN/);
    const env = { WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_APP_SECRET: 's', WHATSAPP_VERIFY_TOKEN: 'v', WHATSAPP_PHONE_NUMBER_ID: '1' };
    assert.equal(whatsappConfig(env).graphVersion, 'v25.0');
    assert.throws(() => whatsappConfig({ ...env, WHATSAPP_GRAPH_VERSION: '25' }));
  });
});

describe('parser', () => {
  test('text with phone + BSUID + contact name', () => {
    const p = parseWebhook(delivery({
      contacts: [{ profile: { name: 'Thandi' }, wa_id: '27820000001', user_id: 'ZA.1001' }],
      messages: [textMsg('wamid.1', { from: '27820000001', userId: 'ZA.1001', body: 'Sawubona' })] }));
    assert.equal(p.inbound.length, 1);
    assert.deepEqual({ ...p.inbound[0], timestamp: 'x' }, { phoneNumberId: PNID, userId: 'ZA.1001', waId: '27820000001',
      messageId: 'wamid.1', timestamp: 'x', kind: 'text', body: 'Sawubona', replyId: null, mediaId: null, profileName: 'Thandi' });
  });
  test('username user: no phone at all, BSUID only', () => {
    const p = parseWebhook(delivery({ contacts: [{ user_id: 'ZA.2002', profile: { name: 'N' } }],
                                      messages: [textMsg('wamid.2', { userId: 'ZA.2002' })] }));
    assert.equal(p.inbound[0].waId, null);
    assert.equal(p.inbound[0].userId, 'ZA.2002');
  });
  test('buttons, lists, template buttons, media caption, reaction; location/contacts content not kept', () => {
    const base = { from_user_id: 'ZA.3', timestamp: ts() };
    const p = parseWebhook(delivery({ messages: [
      { ...base, id: 'b1', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'q:abc', title: 'Yes, pay' } } },
      { ...base, id: 'b2', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'sku:W-A', title: 'Heritage' } } },
      { ...base, id: 'b3', type: 'button', button: { text: 'Stop', payload: 'STOP' } },
      { ...base, id: 'b4', type: 'image', image: { id: 'MEDIA1', caption: 'like this?' } },
      { ...base, id: 'b5', type: 'reaction', reaction: { message_id: 'x', emoji: '👍' } },
      { ...base, id: 'b6', type: 'location', location: { latitude: -29.85, longitude: 31.02 } },
      { ...base, id: 'b7', type: 'order', order: {} },
    ] }));
    const k = Object.fromEntries(p.inbound.map((m) => [m.messageId, m]));
    assert.deepEqual([k.b1.kind, k.b1.replyId, k.b1.body], ['interactive', 'q:abc', 'Yes, pay']);
    assert.equal(k.b2.replyId, 'sku:W-A');
    assert.deepEqual([k.b3.kind, k.b3.replyId], ['button', 'STOP']);
    assert.deepEqual([k.b4.kind, k.b4.mediaId, k.b4.body], ['image', 'MEDIA1', 'like this?']);
    assert.deepEqual([k.b5.kind, k.b5.body], ['reaction', '👍']);
    assert.deepEqual([k.b6.kind, k.b6.body], ['location', null]);
    assert.equal(k.b7.kind, 'unsupported');
  });
  test('system messages become rekeys (not inbound)', () => {
    const p = parseWebhook(delivery({ messages: [
      { from_user_id: 'ZA.NEW1', id: 's1', timestamp: ts(), type: 'system',
        system: { type: 'user_changed_user_id', body: 'x', user_id: 'ZA.NEW1', previous_user_id: 'ZA.OLD1' } },
      { from: '27820000009', id: 's2', timestamp: ts(), type: 'system',
        system: { type: 'user_changed_number', body: 'x', wa_id: '27820000009', user_id: 'ZA.NEW2', previous_user_id: 'ZA.OLD2' } },
    ] }));
    assert.equal(p.inbound.length, 0);
    assert.deepEqual(p.rekeys, [
      { phoneNumberId: PNID, previousUserId: 'ZA.OLD1', userId: 'ZA.NEW1', waId: null },
      { phoneNumberId: PNID, previousUserId: 'ZA.OLD2', userId: 'ZA.NEW2', waId: '27820000009' }]);
  });
  test('statuses; junk and other objects are skipped', () => {
    const p = parseWebhook(delivery({ statuses: [{ id: 'wamid.out', status: 'delivered', recipient_user_id: 'ZA.1' },
                                                 { id: 'wamid.out', status: 'weird' }] }));
    assert.deepEqual(p.statuses, [{ providerMessageId: 'wamid.out', status: 'delivered' }]);
    assert.equal(p.skipped, 1);
    assert.equal(parseWebhook({ object: 'page', entry: [] }).inbound.length, 0);
    assert.equal(parseWebhook(delivery({ messages: [{ id: 'x', type: 'text', text: { body: 'no sender' }, timestamp: ts() }] })).inbound.length, 0);
    assert.equal(parseWebhook(delivery({ messages: [{ from_user_id: 'ZA.1', id: 'x', type: 'text', text: { body: 'no ts' } }] })).inbound.length, 0);
  });
});

describe('renderer', () => {
  test('ZAR formatting', () => {
    assert.equal(formatZar(125000), 'R1 250.00');
    assert.equal(formatZar(5), 'R0.05');
    assert.equal(formatZar(123456789), 'R1 234 567.89');
    assert.throws(() => formatZar(1.5));
  });
  test('checkout link, paid (normal + on hold), status, notices — all from server values', () => {
    const link = renderOutbound({ type: 'template', template: 'checkout_link', order_number: 'INK-001020', total_cents: 134900,
                                  currency: 'ZAR', url: 'https://checkout.paystack.com/abc', hold_expires_at: '2026-11-28T10:30:00Z' });
    assert.match(link.text.body, /INK-001020 — total R1 349\.00/);
    assert.match(link.text.body, /https:\/\/checkout\.paystack\.com\/abc/);
    assert.match(link.text.body, /until 12:30/);                       // SAST
    assert.equal(link.text.preview_url, true);
    assert.match(renderOutbound({ type: 'template', template: 'paid_confirmation', order_number: 'INK-1', total_cents: 100, currency: 'ZAR', on_hold: false }).text.body, /Ngiyabonga!.*INK-1 \(R1\.00\) is confirmed/);
    assert.match(renderOutbound({ type: 'template', template: 'paid_confirmation', order_number: 'INK-1', total_cents: 100, currency: 'ZAR', on_hold: true }).text.body, /double-checking stock/);
    assert.match(renderOutbound({ type: 'template', template: 'order_status', orders: [
      { order_number: 'INK-2', status: 'confirmed', fulfilment_status: 'handed_to_courier', total_cents: 50000, currency: 'ZAR' }] }).text.body,
      /INK-2: with the courier · R500\.00/);
    assert.match(renderOutbound({ type: 'template', template: 'order_status', orders: [] }).text.body, /couldn't find/);
    assert.match(renderOutbound({ type: 'template', template: 'handoff_notice' }).text.body, /as soon as possible/);
  });
  test('refuses unknown templates, missing URLs, other currencies, empty text', () => {
    assert.throws(() => renderOutbound({ type: 'template', template: 'discount' }));
    assert.throws(() => renderOutbound({ type: 'template', template: 'checkout_link', total_cents: 1, currency: 'ZAR', url: 'http://x' }));
    assert.throws(() => renderOutbound({ type: 'template', template: 'paid_confirmation', total_cents: 1, currency: 'USD' }));
    assert.throws(() => renderOutbound({ type: 'text', text: '  ' }));
  });
});

function fakeGraph(responder) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return responder(calls.length, init);
  };
  return { calls, fetchImpl };
}
const reply = (status, json) => ({ status, json: async () => json });

describe('Graph sender outcomes', () => {
  const msg = { type: 'text', text: { body: 'hi' } };
  test('sent: phone goes in `to`, auth header, version in URL', async () => {
    const g = fakeGraph(() => reply(200, { messages: [{ id: 'wamid.OUT1' }] }));
    const r = await sendWhatsAppMessage({ config: CFG, phoneNumberId: PNID, to: '27820000001', recipient: 'ZA.1', message: msg, fetchImpl: g.fetchImpl });
    assert.deepEqual(r, { outcome: 'sent', providerMessageId: 'wamid.OUT1' });
    assert.equal(g.calls[0].url, `https://graph.facebook.com/v25.0/${PNID}/messages`);
    assert.equal(g.calls[0].init.headers.Authorization, 'Bearer test-token');
    assert.equal(g.calls[0].body.to, '27820000001');
    assert.equal(g.calls[0].body.recipient, undefined);
  });
  test('no phone → BSUID in `recipient`', async () => {
    const g = fakeGraph(() => reply(200, { messages: [{ id: 'wamid.OUT2' }] }));
    await sendWhatsAppMessage({ config: CFG, phoneNumberId: PNID, to: null, recipient: 'ZA.2', message: msg, fetchImpl: g.fetchImpl });
    assert.equal(g.calls[0].body.recipient, 'ZA.2');
    assert.equal(g.calls[0].body.to, undefined);
  });
  test('throttled → not_sent; refused → failed; 5xx / no id / timeout / network → uncertain', async () => {
    const cases = [
      [reply(429, { error: { code: 130429 } }), 'not_sent'],
      [reply(400, { error: { code: 131056 } }), 'not_sent'],
      [reply(400, { error: { code: 131030 } }), 'failed'],
      [reply(401, { error: { code: 190 } }), 'failed'],
      [reply(503, {}), 'uncertain'],
      [reply(200, {}), 'uncertain'],
    ];
    for (const [res, want] of cases) {
      const g = fakeGraph(() => res);
      assert.equal((await sendWhatsAppMessage({ config: CFG, phoneNumberId: PNID, to: '1', message: msg, fetchImpl: g.fetchImpl })).outcome, want);
    }
    // (AbortSignal.timeout's timer doesn't keep Node alive on its own; a real fetch's socket would.)
    const hang = async (_u, init) => new Promise((_, rej) => {
      const keepAlive = setTimeout(() => {}, 5000);
      init.signal.addEventListener('abort', () => { clearTimeout(keepAlive); rej(init.signal.reason); });
    });
    assert.deepEqual(await sendWhatsAppMessage({ config: CFG, phoneNumberId: PNID, to: '1', message: msg, fetchImpl: hang, timeoutMs: 30 }),
                     { outcome: 'uncertain', error: 'timeout' });
    const boom = async () => { throw new TypeError('fetch failed'); };
    assert.equal((await sendWhatsAppMessage({ config: CFG, phoneNumberId: PNID, to: '1', message: msg, fetchImpl: boom })).outcome, 'uncertain');
  });
  test('never sends from a number other than the configured one', async () => {
    const g = fakeGraph(() => reply(200, { messages: [{ id: 'x' }] }));
    const r = await sendWhatsAppMessage({ config: CFG, phoneNumberId: '999', to: '1', message: msg, fetchImpl: g.fetchImpl });
    assert.equal(r.outcome, 'failed');
    assert.equal(g.calls.length, 0);
  });
});

describe('echo + worker time budget', () => {
  test('echo: agent turn echoes text; media-only gets a polite note; paused gets nothing', () => {
    assert.match(echoReplies('agent', [{ kind: 'text', body: 'hi' }, { kind: 'text', body: 'gold watch?' }])[0].text, /“hi \/ gold watch\?”/);
    assert.match(echoReplies('agent', [{ kind: 'image', body: null }])[0].text, /only read text/);
    assert.deepEqual(echoReplies('server', [{ kind: 'text', body: 'hi' }]), []);
  });
  test('a unit starts only if its worst case fits; slow DB never overruns the deadline', async () => {
    for (const delay of [0, 2000, 8000]) {
      let clock = 0;
      let turnsLeft = 100, outbox = 0;
      const rpc = async (fn) => {
        clock += delay;
        if (fn === 'commerce_wa_claim_turn') return turnsLeft-- > 0 ? { claimed: true, turn_id: 't', lease_token: 'k', kind: 'agent' } : { claimed: false };
        if (fn === 'commerce_wa_turn_messages') return { ok: true, messages: [{ kind: 'text', body: 'x' }] };
        if (fn === 'commerce_wa_complete_turn') { outbox++; return { ok: true }; }
        if (fn === 'commerce_wa_claim_outbound') return outbox > 0 && outbox-- ? [{ id: 1, claim_token: 'c', payload: { type: 'text', text: 'x' }, to: '1', phone_number_id: PNID }] : [];
        if (fn === 'commerce_wa_outbound_result') return { ok: true };
        throw new Error(fn);
      };
      const slowGraph = async () => { clock += 8000; return reply(200, { messages: [{ id: 'w' }] }); };   // its full timeout
      for (const hints of [[], ['conv-1']]) {           // scheduled run (send first) and webhook run (turn first)
        clock = 0; turnsLeft = 100; outbox = 3;
        const w = await runWhatsAppWorker({ rpc, config: CFG, fetchImpl: slowGraph, deadline: 50000, now: () => clock,
                                            conversationIds: hints, maxTurns: 100, maxSends: 100 });
        assert.ok(clock <= 50000, `delay ${delay}: finished at ${clock}`);
        assert.ok(w.turns.length >= 1 && w.sends.length >= 1, `delay ${delay} hints ${hints.length}: both queues served`);
      }
    }
    assert.ok(TURN_STEP_MS === 25000 && SEND_STEP_MS === 25000);
  });
});

// ── Part 2: end to end on real PostgreSQL ──────────────────────────────────
const DB = 'wa2b_' + crypto.randomBytes(4).toString('hex');
function psql(db, sql) {
  const base = ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-d', db];
  const [cmd, args] = process.env.WA2B_CONTAINER
    ? ['docker', ['exec', '-i', process.env.WA2B_CONTAINER, 'psql', '-U', process.env.PGUSER || 'postgres', ...base]]
    : ['psql', base];
  return execFileSync(cmd, args, { input: sql, encoding: 'utf8', maxBuffer: 1 << 26 }).trim();
}
let pgAvailable = true;
try { psql('postgres', 'select 1;'); } catch { pgAvailable = false; }

const lit = (v) => v === null || v === undefined ? 'NULL'
  : `'${(typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/'/g, "''")}'`;
// Same contract as lib/commerce/db.js rpc(): named arguments, JSON result. (PostgREST stand-in.)
async function rpc(fn, args = {}) {
  if (!fn.startsWith('commerce_')) throw new Error('Only commerce_* functions may be called');
  const params = Object.entries(args).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
  const out = psql(DB, `select to_jsonb(public.${fn}(${params}))::text;`);
  return out === '' ? null : JSON.parse(out);
}
const q = (sql) => psql(DB, sql);

describe('end to end on real PostgreSQL (webhook → store → worker → Graph → statuses)', { skip: !pgAvailable && 'no PostgreSQL reachable' }, () => {
  before(() => {
    psql('postgres', `create database ${DB};`);
    q("do $$ begin if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role; create role anon; create role authenticated; end if; end $$;");
    for (const f of ['001_commerce_core', '003_seed_test_store', '005_whatsapp_agent', '007_whatsapp_bsuid_outbox']) {
      q(readFileSync(path.join(root, 'supabase', `${f}.sql`), 'utf8'));
    }
  });
  after(() => {
    psql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname='${DB}' and pid <> pg_backend_pid();`);
    psql('postgres', `drop database if exists ${DB};`);
  });

  const post = async (payload, { secret = SECRET, rpcImpl = rpc } = {}) => {
    const raw = Buffer.from(JSON.stringify(payload));
    return handleWebhookPost({ rawBody: raw, signatureHeader: sign(raw, secret), config: CFG, rpc: rpcImpl });
  };
  const work = (fetchImpl, conversationIds = []) =>
    runWhatsAppWorker({ rpc, config: CFG, fetchImpl, deadline: Date.now() + 50000, conversationIds });
  let seq = 0;
  const okGraph = () => fakeGraph(() => reply(200, { messages: [{ id: `wamid.OUT.${++seq}` }] }));

  test('E1 text in → stored once (duplicate ignored) → echo sent to the phone → delivered → read', async () => {
    const d = delivery({ contacts: [{ profile: { name: 'Thandi' }, wa_id: '27820001001', user_id: 'ZA.11001' }],
                         messages: [textMsg('wamid.E1', { from: '27820001001', userId: 'ZA.11001', body: 'Sawubona!' })] });
    const r1 = await post(d);
    const r2 = await post(d);                                            // Meta redelivers
    assert.equal(r1.status, 200); assert.equal(r1.body.stored, 1); assert.equal(r2.body.duplicates, 1);
    assert.equal(q("select count(*) from commerce.wa_inbound where wa_message_id = 'wamid.E1';"), '1');
    const g = okGraph();
    const w = await work(g.fetchImpl, r1.conversationIds);
    assert.equal(w.turns.length, 1); assert.equal(w.sends.length, 1);
    assert.equal(g.calls.length, 1);
    assert.equal(g.calls[0].body.to, '27820001001');
    assert.match(g.calls[0].body.text.body, /You said: “Sawubona!”/);
    const outId = g.calls[0] && `wamid.OUT.${seq}`;
    assert.equal(q(`select status from commerce.wa_outbox where provider_message_id = '${outId}';`), 'sent');
    await post(delivery({ statuses: [{ id: outId, status: 'delivered', recipient_user_id: 'ZA.11001' }] }));
    await post(delivery({ statuses: [{ id: outId, status: 'read' }] }));
    await post(delivery({ statuses: [{ id: outId, status: 'delivered' }] }));   // late, out of order
    assert.equal(q(`select status from commerce.wa_outbox where provider_message_id = '${outId}';`), 'read');
    const again = await work(okGraph().fetchImpl);                       // nothing left: no second reply
    assert.equal(again.turns.length + again.sends.length, 0);
  });

  test('E2 bad signature → 401 and nothing stored; DB failure → 500 (Meta retries)', async () => {
    const d = delivery({ messages: [textMsg('wamid.E2', { from: '27820001002', userId: 'ZA.11002' })] });
    assert.equal((await post(d, { secret: 'wrong' })).status, 401);
    assert.equal(q("select count(*) from commerce.wa_inbound where wa_message_id = 'wamid.E2';"), '0');
    const failing = async () => { throw new Error('Database call failed'); };
    assert.equal((await post(d, { rpcImpl: failing })).status, 500);
  });

  test('E3 username customer (no phone) → reply addressed by BSUID', async () => {
    const r = await post(delivery({ messages: [textMsg('wamid.E3', { userId: 'ZA.11003', body: 'hi' })] }));
    const g = okGraph();
    await work(g.fetchImpl, r.conversationIds);
    assert.equal(g.calls[0].body.recipient, 'ZA.11003');
    assert.equal(g.calls[0].body.to, undefined);
  });

  test('E4 message for another business number → ignored, nothing stored', async () => {
    const r = await post(delivery({ pnid: '5550000000', messages: [textMsg('wamid.E4', { from: '27820001004', userId: 'ZA.11004' })] }));
    assert.equal(r.status, 200); assert.equal(r.body.ignored, 1);
    assert.equal(q("select count(*) from commerce.wa_inbound where wa_message_id = 'wamid.E4';"), '0');
  });

  test('E5 a person has the conversation → message stored for the owner, no bot reply', async () => {
    const r0 = await post(delivery({ messages: [textMsg('wamid.E5a', { userId: 'ZA.11005' })] }));
    await work(okGraph().fetchImpl, r0.conversationIds);
    const conv = q("select c.id from commerce.wa_conversations c join commerce.wa_identities i on i.id = c.identity_id where i.user_id = 'ZA.11005';");
    q(`select public.commerce_wa_owner_set_mode('${conv}', 'human_active', 'owner:test');`);
    const r = await post(delivery({ messages: [textMsg('wamid.E5b', { userId: 'ZA.11005', body: 'are you there?' })] }));
    assert.deepEqual(r.conversationIds, []);                             // webhook doesn't start a bot turn
    const g = okGraph();
    const w = await work(g.fetchImpl);                                   // cron path still processes it…
    assert.equal(g.calls.length, 0);                                      // …without replying
    assert.equal(w.turns.find((t) => t.kind === 'server')?.outcome, 'committed');
    assert.equal(q("select answer_outcome from commerce.wa_inbound where wa_message_id = 'wamid.E5b';"), 'stored_only');
    assert.notEqual(q(`select owner_unread_since from commerce.wa_conversations where id = '${conv}';`), '');
  });

  test('E6 Graph timeout → uncertain + owner task; never resent automatically', async () => {
    const r = await post(delivery({ messages: [textMsg('wamid.E6', { userId: 'ZA.11006' })] }));
    const hang = fakeGraph(() => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; });
    await work(hang.fetchImpl, r.conversationIds);
    assert.equal(hang.calls.length, 1);
    const conv = r.conversationIds[0];
    assert.equal(q(`select status from commerce.wa_outbox where conversation_id = '${conv}';`), 'uncertain');
    assert.equal(q(`select count(*) from commerce.handoff_tasks where active_key = 'wa_uncertain:${conv}';`), '1');
    const g = okGraph();
    await work(g.fetchImpl);
    assert.equal(g.calls.filter((c) => c.body.recipient === 'ZA.11006').length, 0);
  });

  test('E7 throttled → re-queued with back-off (not resent at once) → sent once the back-off passes', async () => {
    const r = await post(delivery({ messages: [textMsg('wamid.E7', { userId: 'ZA.11007' })] }));
    const conv = r.conversationIds[0];
    const throttled = fakeGraph(() => reply(429, { error: { code: 130429 } }));
    await work(throttled.fetchImpl, r.conversationIds);
    assert.equal(throttled.calls.length, 1);
    assert.equal(q(`select status from commerce.wa_outbox where conversation_id = '${conv}';`), 'queued');
    const g = okGraph();
    await work(g.fetchImpl);
    assert.equal(g.calls.filter((c) => c.body.recipient === 'ZA.11007').length, 0);
    q(`update commerce.wa_outbox set not_before = now() - interval '1 second' where conversation_id = '${conv}';`);
    await work(g.fetchImpl);
    assert.equal(g.calls.filter((c) => c.body.recipient === 'ZA.11007').length, 1);
    assert.equal(q(`select status from commerce.wa_outbox where conversation_id = '${conv}';`), 'sent');
  });

  test('E8 Meta system message (user changed id) → same customer, same conversation', async () => {
    const r1 = await post(delivery({ messages: [textMsg('wamid.E8a', { userId: 'ZA.11008' })] }));
    await work(okGraph().fetchImpl, r1.conversationIds);
    const sys = await post(delivery({ messages: [{ from_user_id: 'ZA.11080', id: 'wamid.E8sys', timestamp: ts(), type: 'system',
      system: { type: 'user_changed_user_id', body: 'x', user_id: 'ZA.11080', previous_user_id: 'ZA.11008' } }] }));
    assert.equal(sys.body.rekeys, 1);
    const r2 = await post(delivery({ messages: [textMsg('wamid.E8b', { userId: 'ZA.11080' })] }));
    assert.deepEqual(r2.conversationIds, r1.conversationIds);
  });

  test('E9 reaction → stored, no turn, no reply', async () => {
    const r = await post(delivery({ messages: [{ from_user_id: 'ZA.11009', id: 'wamid.E9', timestamp: ts(), type: 'reaction',
                                                 reaction: { message_id: 'x', emoji: '👍' } }] }));
    assert.equal(r.body.stored, 1); assert.deepEqual(r.conversationIds, []);
    const g = okGraph();
    await work(g.fetchImpl);
    assert.equal(g.calls.filter((c) => c.body.recipient === 'ZA.11009').length, 0);
  });

  test('E10 two quick messages in one delivery → ONE coherent reply', async () => {
    const r = await post(delivery({ messages: [
      textMsg('wamid.E10a', { userId: 'ZA.11010', body: 'hi' }),
      textMsg('wamid.E10b', { userId: 'ZA.11010', body: 'do you have gold watches?' })] }));
    const g = okGraph();
    await work(g.fetchImpl, r.conversationIds);
    const mine = g.calls.filter((c) => c.body.recipient === 'ZA.11010');
    assert.equal(mine.length, 1);
    assert.match(mine[0].body.text.body, /hi \/ do you have gold watches\?/);
  });

  test('E11 image only → polite text-only note', async () => {
    const r = await post(delivery({ messages: [{ from_user_id: 'ZA.11011', id: 'wamid.E11', timestamp: ts(), type: 'image', image: { id: 'M1' } }] }));
    const g = okGraph();
    await work(g.fetchImpl, r.conversationIds);
    assert.match(g.calls.find((c) => c.body.recipient === 'ZA.11011').body.text.body, /only read text/);
  });

  test('E12 corrupt outbox payload → failed + owner task (not uncertain, nothing sent)', async () => {
    const r = await post(delivery({ messages: [textMsg('wamid.E12', { userId: 'ZA.11012' })] }));
    const conv = r.conversationIds[0];
    await runWhatsAppWorker({ rpc, config: CFG, fetchImpl: okGraph().fetchImpl, deadline: Date.now() + 50000,
                              conversationIds: r.conversationIds, maxSends: 0 });
    q(`update commerce.wa_outbox set payload = '{"type":"template","template":"made_up"}' where conversation_id = '${conv}';`);
    const g = okGraph();
    await work(g.fetchImpl);
    assert.equal(g.calls.filter((c) => c.body.recipient === 'ZA.11012').length, 0);
    assert.equal(q(`select status from commerce.wa_outbox where conversation_id = '${conv}';`), 'failed');
    assert.equal(q(`select count(*) from commerce.handoff_tasks where active_key = 'wa_failed:${conv}';`), '1');
  });

  test('E13 no time left → nothing claimed, no lease left behind', async () => {
    const r = await post(delivery({ messages: [textMsg('wamid.E13', { userId: 'ZA.11013' })] }));
    const g = okGraph();
    const w = await runWhatsAppWorker({ rpc, config: CFG, fetchImpl: g.fetchImpl, deadline: Date.now() + 1000, conversationIds: r.conversationIds });
    assert.equal(w.turns.length + w.sends.length, 0);
    assert.equal(q(`select count(*) from commerce.wa_conversations where id = '${r.conversationIds[0]}' and turn_lease_token is not null;`), '0');
  });
});
