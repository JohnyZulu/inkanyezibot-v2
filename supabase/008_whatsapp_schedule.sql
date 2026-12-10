-- ════════════════════════════════════════════════════════════════════════════
-- Inkanyezi Commerce — WhatsApp worker schedule (Supabase pg_cron + pg_net)
-- File: supabase/008_whatsapp_schedule.sql
--
-- Run this AFTER the step 2b code is deployed on Vercel.
-- Every minute the database checks whether there is WhatsApp work (an unanswered message, a
-- queued reply, or a send whose claim lapsed). ONLY then does it call the WhatsApp worker on
-- Vercel. Idle minutes cost nothing. The worker normally runs right after each incoming message
-- anyway (webhook after()); this is the safety net.
--
-- It reuses the CRON_SECRET already stored in Vault by 004 Part B ('commerce_cron_secret').
--
-- STEP 1 — store the worker URL in Vault (run once; change the domain if yours differs):
--   select vault.create_secret('https://inkanyezibot-v2.vercel.app/api/whatsapp/worker', 'whatsapp_worker_url');
--
-- STEP 2 — run everything below.
-- ════════════════════════════════════════════════════════════════════════════

create extension if not exists pg_net;

select cron.schedule(
  'commerce-wa-worker',
  '* * * * *',
  $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'whatsapp_worker_url'),
    headers := jsonb_build_object(
                 'Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'commerce_cron_secret')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 58000
  )
  where exists (select 1 from commerce.wa_inbound i join commerce.wa_conversations c on c.id = i.conversation_id
                 where i.answered_at is null and c.mode <> 'closed')
     or exists (select 1 from commerce.wa_outbox
                 where (status = 'queued' and (not_before is null or not_before <= now()))
                    or (status = 'sending' and claim_until <= now()));
  $$
);

-- Check:
select jobname, schedule, active from cron.job order by jobname;
-- Recent runs:  select jobname, status, return_message, start_time from cron.job_run_details
--               where jobname = 'commerce-wa-worker' order by start_time desc limit 10;
-- Worker answers: select status_code, left(content::text, 300) from net._http_response order by created desc limit 10;
