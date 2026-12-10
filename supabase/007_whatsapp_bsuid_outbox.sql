-- ════════════════════════════════════════════════════════════════════════════
-- Inkanyezi Commerce — Milestone 2 step 2b: identity by Meta user ID + send retries
-- File: supabase/007_whatsapp_bsuid_outbox.sql        Run AFTER 005 (already live).
--
-- Paste the WHOLE file into Supabase → SQL Editor → Run ("Run without RLS" — the commerce
-- schema is private, same as 001/005). Run it ONCE. It changes no existing data.
--
-- Why: Meta now identifies WhatsApp users by a business-scoped user ID (BSUID, e.g.
-- "ZA.13491208655302741918"). It is ALWAYS in the webhook (`from_user_id`); the phone number
-- (`from`) may be left out for users who adopt a WhatsApp username. 005 keyed customers on the
-- phone number, so this file:
--   1. adds wa_identities.user_id (BSUID) as the main key; the phone becomes optional.
--      owner_ref stays immutable — orders keep their owner whatever Meta's ids do.
--   2. replaces commerce_wa_record_inbound (new signature: user id + optional phone).
--   3. adds commerce_wa_rekey_identity for Meta's system messages
--      (user_changed_user_id / user_changed_number).
--   4. outbox: claim returns the BSUID as `recipient`; a definite "not sent, try later"
--      (rate limit) is re-queued with back-off instead of failing; a failed send opens an
--      owner task.
--   5. reactions (👍 on a message) are stored but never trigger a reply.
-- ════════════════════════════════════════════════════════════════════════════

-- ─── 1. Identity: BSUID first, phone optional ─────────────────────────────
alter table commerce.wa_identities alter column wa_id drop not null;
alter table commerce.wa_identities add column user_id text
  check (user_id ~ '^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$');                       -- PII (identifier)
alter table commerce.wa_identities add constraint wa_identity_has_key check (user_id is not null or wa_id is not null);
create unique index wa_identities_user_id_uq on commerce.wa_identities (channel_id, user_id) where user_id is not null;

-- owner_ref / store / channel: never change. user_id / wa_id: may be FILLED (null → value) at
-- any time, but CHANGED (value → other value) only by commerce_wa_rekey_identity, which sets
-- a transaction-local flag. So a bug elsewhere can't silently move a customer's identity.
create or replace function commerce.wa_identity_immutable() returns trigger
language plpgsql set search_path = commerce, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from wa_channels c where c.id = new.channel_id and c.store_id = new.store_id) then
      raise exception 'wa identity store must match its channel store';
    end if;
    return new;
  end if;
  if new.owner_ref is distinct from old.owner_ref or new.store_id is distinct from old.store_id
     or new.channel_id is distinct from old.channel_id then
    raise exception 'wa identity owner_ref/store/channel are immutable';
  end if;
  if coalesce(current_setting('commerce.wa_rekey', true), 'off') <> 'on' and (
       (old.wa_id is not null and new.wa_id is distinct from old.wa_id)
    or (old.user_id is not null and new.user_id is distinct from old.user_id)) then
    raise exception 'wa identity user_id/wa_id can only be changed by commerce_wa_rekey_identity';
  end if;
  return new;
end $$;

-- ─── 2. Inbound, keyed by BSUID ────────────────────────────────────────────
drop function public.commerce_wa_record_inbound(text, text, text, timestamptz, text, text, text, text, text);

-- p_user_id = from_user_id (BSUID, always sent by Meta). p_wa_id = from (phone) when Meta includes it.
-- At least one is required. Phone-only calls still work (older payloads); such an identity adopts
-- the BSUID the first time one arrives.
create function public.commerce_wa_record_inbound(
  p_phone_number_id text, p_user_id text, p_wa_id text, p_wa_message_id text, p_wa_timestamp timestamptz,
  p_kind text, p_body text default null, p_reply_id text default null, p_media_id text default null,
  p_profile_name text default null
) returns jsonb
language plpgsql security definer set search_path = commerce, pg_temp as $$
declare
  v_chan wa_channels; v_ident wa_identities; v_conv wa_conversations; v_id bigint; v_kind text;
  v_uid text := nullif(trim(p_user_id), ''); v_phone text := nullif(trim(p_wa_id), '');
begin
  select * into v_chan from wa_channels where phone_number_id = p_phone_number_id;
  if not found then return jsonb_build_object('ok',false,'code','unknown_channel'); end if;
  perform wa_settings_for(v_chan.store_id);
  if v_uid is not null and v_uid !~ '^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$' then
    return jsonb_build_object('ok',false,'code','invalid_sender');
  end if;
  if v_phone is not null and v_phone !~ '^[0-9]{6,20}$' then v_phone := null; end if;   -- phone is optional
  if v_uid is null and v_phone is null then return jsonb_build_object('ok',false,'code','invalid_sender'); end if;
  if coalesce(p_wa_message_id, '') = '' or p_wa_timestamp is null then
    return jsonb_build_object('ok',false,'code','invalid_message');
  end if;
  v_kind := case when p_kind in ('text','button','interactive','image','audio','video','document','sticker',
                                 'location','contacts','reaction') then p_kind else 'unsupported' end;

  -- Two webhook deliveries for the same NEW sender can arrive at once: serialise per sender.
  perform pg_advisory_xact_lock(hashtext('wa_ident:' || v_chan.id || ':' || coalesce(v_uid, 'phone:' || v_phone)));

  if v_uid is not null then
    select * into v_ident from wa_identities where channel_id = v_chan.id and user_id = v_uid for update;
  end if;
  if v_ident.id is null and v_phone is not null then
    -- legacy / phone-only identity with no BSUID yet → adopt this BSUID
    select * into v_ident from wa_identities where channel_id = v_chan.id and wa_id = v_phone
       and (user_id is null or v_uid is null) for update;
  end if;
  if v_ident.id is null then
    insert into wa_identities (store_id, channel_id, user_id, wa_id, display_name)
    values (v_chan.store_id, v_chan.id, v_uid,
            case when v_phone is not null and not exists (select 1 from wa_identities x where x.channel_id = v_chan.id
                                                            and x.wa_id = v_phone) then v_phone end,
            left(nullif(p_profile_name,''), 80))
    returning * into v_ident;
  else
    update wa_identities
       set user_id = coalesce(user_id, v_uid),
           wa_id = coalesce(wa_id, case when v_phone is not null and not exists (
                                     select 1 from wa_identities x where x.channel_id = v_chan.id and x.wa_id = v_phone)
                                   then v_phone end),
           display_name = coalesce(left(nullif(p_profile_name,''), 80), display_name),
           updated_at = now()
     where id = v_ident.id returning * into v_ident;
  end if;

  insert into wa_conversations (store_id, identity_id) values (v_chan.store_id, v_ident.id)
  on conflict (identity_id) do nothing;
  select * into v_conv from wa_conversations where identity_id = v_ident.id;

  insert into wa_inbound (store_id, channel_id, conversation_id, wa_message_id, wa_timestamp, kind, body, reply_id, media_id,
                          answered_at, answer_outcome)
  values (v_chan.store_id, v_chan.id, v_conv.id, p_wa_message_id, p_wa_timestamp, v_kind,
          left(p_body, 4096), left(p_reply_id, 200), left(p_media_id, 200),
          case when v_kind = 'reaction' then clock_timestamp() end,          -- a 👍 never triggers a reply
          case when v_kind = 'reaction' then 'ignored' end)
  on conflict (channel_id, wa_message_id) do nothing returning id into v_id;

  if v_id is null then
    return jsonb_build_object('ok',true,'is_new',false,'conversation_id',v_conv.id,'mode',v_conv.mode);
  end if;

  update wa_conversations
     set last_inbound_at = greatest(coalesce(last_inbound_at, '-infinity'), least(p_wa_timestamp, clock_timestamp())),
         owner_unread_since = case when mode <> 'bot_active' then coalesce(owner_unread_since, clock_timestamp())
                                   else owner_unread_since end,
         updated_at = now()
   where id = v_conv.id;
  return jsonb_build_object('ok',true,'is_new',true,'inbound_id',v_id,'conversation_id',v_conv.id,'mode',v_conv.mode,
                            'needs_turn', v_kind <> 'reaction');
end $$;

-- ─── 3. Rekey from Meta system messages ───────────────────────────────────
-- user_changed_user_id: previous_user_id → user_id.  user_changed_number: same, plus the new phone.
-- The identity (and its immutable owner_ref, conversation and orders) stays the same row.
-- If the NEW id already belongs to another identity (the customer messaged before this notice
-- arrived), nothing is merged automatically: an owner task is opened instead.
create function public.commerce_wa_rekey_identity(p_phone_number_id text, p_previous_user_id text,
                                                  p_user_id text, p_wa_id text default null)
returns jsonb
language plpgsql security definer set search_path = commerce, pg_temp as $$
declare v_chan wa_channels; v_ident wa_identities; v_other uuid; v_phone text := nullif(trim(p_wa_id), '');
begin
  select * into v_chan from wa_channels where phone_number_id = p_phone_number_id;
  if not found then return jsonb_build_object('ok',false,'code','unknown_channel'); end if;
  if coalesce(p_user_id,'') !~ '^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$'
     or coalesce(p_previous_user_id,'') !~ '^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$' then
    return jsonb_build_object('ok',false,'code','invalid_user_id');
  end if;
  if v_phone is not null and v_phone !~ '^[0-9]{6,20}$' then v_phone := null; end if;
  perform pg_advisory_xact_lock(hashtext('wa_ident:' || v_chan.id || ':' || p_previous_user_id));
  perform pg_advisory_xact_lock(hashtext('wa_ident:' || v_chan.id || ':' || p_user_id));

  select * into v_ident from wa_identities where channel_id = v_chan.id and user_id = p_previous_user_id for update;
  if not found then
    if exists (select 1 from wa_identities where channel_id = v_chan.id and user_id = p_user_id) then
      return jsonb_build_object('ok',true,'applied',false,'code','already_applied');
    end if;
    return jsonb_build_object('ok',true,'applied',false,'code','unknown_identity');
  end if;
  select id into v_other from wa_identities where channel_id = v_chan.id and user_id = p_user_id and id <> v_ident.id;
  if v_other is not null then
    perform open_task(v_chan.store_id, null, 'wa_identity_conflict', 'support', 'normal',
      'A WhatsApp customer changed their number/ID and now appears as two customers — check before merging',
      'wa_identity_conflict:' || v_ident.id, jsonb_build_object('identity_id', v_ident.id, 'other_identity_id', v_other));
    return jsonb_build_object('ok',true,'applied',false,'code','conflict');
  end if;

  perform set_config('commerce.wa_rekey', 'on', true);
  update wa_identities
     set user_id = p_user_id,
         wa_id = case when v_phone is null then wa_id
                      when exists (select 1 from wa_identities x where x.channel_id = v_chan.id and x.wa_id = v_phone
                                     and x.id <> v_ident.id) then null      -- don't steal another identity's phone
                      else v_phone end,
         updated_at = now()
   where id = v_ident.id;
  perform set_config('commerce.wa_rekey', 'off', true);
  perform audit(v_chan.store_id, 'wa_identity', v_ident.id, 'rekeyed', 'meta', null, null,
                jsonb_build_object('phone_changed', v_phone is not null));
  return jsonb_build_object('ok',true,'applied',true,'identity_id',v_ident.id);
end $$;

-- ─── 4. Outbox: recipient, retry with back-off, failure task ──────────────
alter table commerce.wa_outbox add column not_before timestamptz;

create or replace function public.commerce_wa_claim_outbound(p_limit int default 5, p_claim_seconds int default 30)
returns jsonb
language plpgsql security definer set search_path = commerce, pg_temp as $$
declare v_row record; v_out jsonb := '[]'; v_tok uuid;
begin
  for v_row in update wa_outbox set status = 'uncertain', claim_token = null, updated_at = clock_timestamp(),
                      last_error = 'send lease expired without a result'
                where status = 'sending' and claim_until <= clock_timestamp() returning store_id, conversation_id loop
    perform open_task(v_row.store_id, null, 'wa_uncertain_send', 'support', 'normal',
      'A WhatsApp message may or may not have been delivered — check before resending',
      'wa_uncertain:' || v_row.conversation_id, jsonb_build_object('conversation_id', v_row.conversation_id));
  end loop;

  for v_row in update wa_outbox o set status = 'window_closed', updated_at = clock_timestamp()
                 from wa_conversations c
                where c.id = o.conversation_id and o.status = 'queued'
                  and (c.last_inbound_at is null or clock_timestamp() > c.last_inbound_at + interval '24 hours')
                returning o.id, o.store_id, o.conversation_id, o.purpose loop
    perform open_task(v_row.store_id, null, 'wa_window_closed', 'support',
      case when v_row.purpose = 'paid_confirmation' then 'high' else 'normal' end,
      'Customer is outside WhatsApp''s 24-hour window — contact them another way',
      'wa_window:' || v_row.conversation_id, jsonb_build_object('conversation_id', v_row.conversation_id));
  end loop;

  -- Oldest queued message per conversation only (keeps order). If that one is backing off
  -- (not_before in the future), the conversation waits — later messages never overtake it.
  for v_row in
    select o.id, o.store_id, o.conversation_id, o.purpose, o.payload, c.last_inbound_at, i.wa_id, i.user_id,
           ch.phone_number_id
      from wa_outbox o join wa_conversations c on c.id = o.conversation_id
      join wa_identities i on i.id = c.identity_id join wa_channels ch on ch.id = i.channel_id
     where o.status = 'queued'
       and (o.not_before is null or o.not_before <= clock_timestamp())
       and o.id = (select min(o2.id) from wa_outbox o2 where o2.conversation_id = o.conversation_id and o2.status = 'queued')
       and not exists (select 1 from wa_outbox o3 where o3.conversation_id = o.conversation_id and o3.status = 'sending')
     order by o.id
     limit greatest(1, least(coalesce(p_limit,5), 25))
     for update of o skip locked
  loop
    if v_row.last_inbound_at is null or clock_timestamp() > v_row.last_inbound_at + interval '24 hours' then
      continue;
    end if;
    v_tok := gen_random_uuid();
    update wa_outbox set status = 'sending', claim_token = v_tok, attempts = attempts + 1,
           claim_until = clock_timestamp() + make_interval(secs => greatest(5, least(coalesce(p_claim_seconds,30), 120))),
           updated_at = clock_timestamp() where id = v_row.id;
    v_out := v_out || jsonb_build_object('id',v_row.id,'claim_token',v_tok,'purpose',v_row.purpose,'payload',v_row.payload,
                                         'to',v_row.wa_id,'recipient',v_row.user_id,'phone_number_id',v_row.phone_number_id);
  end loop;
  return v_out;
end $$;

-- Outcomes: 'sent' (Meta accepted; provider id required) · 'failed' (Meta definitely refused) ·
-- 'not_sent' (Meta definitely did NOT accept it but says try later, e.g. rate limit → re-queued
-- with back-off 30 s × attempts, max 5 attempts) · 'uncertain' (timeout / no answer → never resent
-- automatically). failed / uncertain open one owner task per conversation.
create or replace function public.commerce_wa_outbound_result(p_id bigint, p_claim_token uuid, p_outcome text,
                                                              p_provider_message_id text default null, p_error text default null)
returns jsonb
language plpgsql security definer set search_path = commerce, pg_temp as $$
declare v_o wa_outbox; v_status text;
begin
  if p_outcome not in ('sent','failed','uncertain','not_sent') then return jsonb_build_object('ok',false,'code','invalid_outcome'); end if;
  if p_outcome = 'sent' and coalesce(p_provider_message_id,'') = '' then return jsonb_build_object('ok',false,'code','provider_id_required'); end if;
  select * into v_o from wa_outbox where id = p_id and status = 'sending' and claim_token = p_claim_token for update;
  if not found then return jsonb_build_object('ok',false,'code','not_claimed'); end if;
  v_status := case when p_outcome = 'not_sent' and v_o.attempts < 5 then 'queued'
                   when p_outcome = 'not_sent' then 'failed' else p_outcome end;
  update wa_outbox set status = v_status, provider_message_id = case when p_outcome = 'sent' then p_provider_message_id end,
         claim_token = null, claim_until = null,
         not_before = case when v_status = 'queued' then clock_timestamp() + make_interval(secs => 30 * v_o.attempts) end,
         sent_at = case when p_outcome = 'sent' then clock_timestamp() end, last_error = left(p_error, 300),
         updated_at = clock_timestamp()
   where id = p_id returning * into v_o;
  if v_status = 'uncertain' then
    perform open_task(v_o.store_id, null, 'wa_uncertain_send', 'support', 'normal',
      'A WhatsApp message may or may not have been delivered — check before resending',
      'wa_uncertain:' || v_o.conversation_id, jsonb_build_object('conversation_id', v_o.conversation_id));
  elsif v_status = 'failed' then
    perform open_task(v_o.store_id, null, 'wa_send_failed', 'support',
      case when v_o.purpose in ('paid_confirmation','checkout_link') then 'high' else 'normal' end,
      'A WhatsApp message could not be delivered — contact the customer another way',
      'wa_failed:' || v_o.conversation_id, jsonb_build_object('conversation_id', v_o.conversation_id, 'purpose', v_o.purpose));
  end if;
  return jsonb_build_object('ok',true,'status',v_status);
end $$;

-- ─── Lock down (same rule as 001/005) ─────────────────────────────────────
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'commerce\_%' loop
    execute format('revoke all on function %s from public', f.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on function %s from authenticated', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
end $$;
revoke all on all functions in schema commerce from public;
