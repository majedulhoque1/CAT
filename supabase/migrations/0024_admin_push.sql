-- 0024: phone notifications for THRIVEabl admins (Samir), sent as Web Push by the notify-admin function.
--
--   1. pg_net (if the server offers it): lets the database call notify-admin.
--   2. admin_push_subscriptions: one row per phone that turned notifications on, with its own
--      switches (messages, bookings, nudges, wins, tests) and quiet hours (Dhaka). Admins read and
--      delete their own rows; writes go through admin_push_save / admin_push_remove.
--   3. admin_push_log: what was sent, held for the morning summary, or failed. Ids only, no names or
--      message text. Service role only.
--   4. admin_push_ping(kind, id): posts {kind, id} to notify-admin. The URL and shared secret live in
--      Vault (notify_admin_url, notify_admin_secret), never in this file. Missing pg_net, Vault or the
--      secrets = it does nothing. It never fails the insert that called it.
--   5. AFTER INSERT triggers on inquiries (Contact form), site_bookings and assessment_submissions.
--   6. admin_push_stats(): counts for the icon badge and the evening "small wins" (service role only).
--   7. pg_cron job every 15 minutes: {kind:'sweep'} for nudges, the morning summary and wins.
-- Forward-only. Rollback: supabase/rollback/0024_admin_push.down.sql

-- 1. pg_net ------------------------------------------------------------------------------------------
do $$ begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net;
  end if;
end $$;

-- 2. subscriptions -------------------------------------------------------------------------------------
create table if not exists public.admin_push_subscriptions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  endpoint    text not null unique check (char_length(endpoint) <= 1000 and endpoint ~ '^https://'),
  p256dh      text not null check (char_length(p256dh) between 80 and 100),
  auth        text not null check (char_length(auth) between 16 and 40),
  prefs       jsonb not null default '{"messages":true,"bookings":true,"nudges":true,"wins":true,"tests":false}'::jsonb,
  quiet_start smallint not null default 22 check (quiet_start between 0 and 23),
  quiet_end   smallint not null default 8 check (quiet_end between 0 and 23),
  device      text check (char_length(device) <= 200),
  failures    integer not null default 0,
  last_ok_at  timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists admin_push_subscriptions_user_idx on public.admin_push_subscriptions (user_id);
alter table public.admin_push_subscriptions enable row level security;
revoke all on public.admin_push_subscriptions from anon, authenticated;
grant select, delete on public.admin_push_subscriptions to authenticated;
grant all on public.admin_push_subscriptions to service_role;
drop policy if exists admin_push_subscriptions_own_read on public.admin_push_subscriptions;
create policy admin_push_subscriptions_own_read on public.admin_push_subscriptions
  for select to authenticated
  using (admin_push_subscriptions.user_id = auth.uid() and public.has_role(auth.uid(), 'admin'));
drop policy if exists admin_push_subscriptions_own_delete on public.admin_push_subscriptions;
create policy admin_push_subscriptions_own_delete on public.admin_push_subscriptions
  for delete to authenticated
  using (admin_push_subscriptions.user_id = auth.uid() and public.has_role(auth.uid(), 'admin'));

-- 3. log --------------------------------------------------------------------------------------------------
create table if not exists public.admin_push_log (
  id              bigint generated always as identity primary key,
  subscription_id uuid references public.admin_push_subscriptions(id) on delete cascade,
  kind            text not null check (kind in ('inquiry','booking','assessment','nudge','digest','win','ping')),
  ref_id          text check (char_length(ref_id) <= 80),
  status          text not null check (status in ('sent','held','digested','failed')),
  http_status     integer,
  created_at      timestamptz not null default now()
);
create index if not exists admin_push_log_kind_ref_idx on public.admin_push_log (kind, ref_id);
create index if not exists admin_push_log_sub_status_idx on public.admin_push_log (subscription_id, status);
alter table public.admin_push_log enable row level security;
revoke all on public.admin_push_log from anon, authenticated;
grant all on public.admin_push_log to service_role;

-- 2b. save / remove a phone ---------------------------------------------------------------------------------
-- prefs keeps only the five known switches; anything else is ignored. A phone that was registered by
-- another admin moves to the caller (same device, new sign-in).
create or replace function public.admin_push_save(
  p_endpoint text, p_p256dh text, p_auth text, p_prefs jsonb default null,
  p_quiet_start integer default 22, p_quiet_end integer default 8, p_device text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_prefs jsonb := '{"messages":true,"bookings":true,"nudges":true,"wins":true,"tests":false}'::jsonb;
  k text;
  v_id uuid;
begin
  if v_uid is null or not public.has_role(v_uid, 'admin') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_endpoint is null or char_length(p_endpoint) > 1000 or p_endpoint !~ '^https://'
     or char_length(coalesce(p_p256dh, '')) not between 80 and 100
     or char_length(coalesce(p_auth, '')) not between 16 and 40 then
    return jsonb_build_object('status', 'invalid');
  end if;
  if p_quiet_start is null or p_quiet_start not between 0 and 23 or p_quiet_end is null or p_quiet_end not between 0 and 23 then
    return jsonb_build_object('status', 'invalid', 'field', 'quiet');
  end if;
  if jsonb_typeof(p_prefs) = 'object' then
    foreach k in array array['messages','bookings','nudges','wins','tests'] loop
      if jsonb_typeof(p_prefs -> k) = 'boolean' then v_prefs := v_prefs || jsonb_build_object(k, p_prefs -> k); end if;
    end loop;
  end if;

  insert into public.admin_push_subscriptions as s (user_id, endpoint, p256dh, auth, prefs, quiet_start, quiet_end, device)
  values (v_uid, p_endpoint, p_p256dh, p_auth, v_prefs, p_quiet_start, p_quiet_end, nullif(left(btrim(coalesce(p_device, '')), 200), ''))
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, prefs = excluded.prefs,
        quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, device = excluded.device,
        failures = 0, updated_at = now()
  returning s.id into v_id;
  return jsonb_build_object('status', 'ok', 'id', v_id);
end;
$$;
revoke all on function public.admin_push_save(text, text, text, jsonb, integer, integer, text) from public;
grant execute on function public.admin_push_save(text, text, text, jsonb, integer, integer, text) to authenticated;

create or replace function public.admin_push_remove(p_endpoint text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_n integer;
begin
  if auth.uid() is null or not public.has_role(auth.uid(), 'admin') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  delete from public.admin_push_subscriptions s where s.endpoint = p_endpoint and s.user_id = auth.uid();
  get diagnostics v_n = row_count;
  return jsonb_build_object('status', 'ok', 'removed', v_n);
end;
$$;
revoke all on function public.admin_push_remove(text) from public;
grant execute on function public.admin_push_remove(text) to authenticated;

-- 4. call notify-admin ----------------------------------------------------------------------------------------
create or replace function public.admin_push_ping(p_kind text, p_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_url text; v_secret text;
begin
  if to_regnamespace('net') is null or to_regnamespace('vault') is null then return; end if;
  select ds.decrypted_secret into v_url from vault.decrypted_secrets ds where ds.name = 'notify_admin_url';
  select ds.decrypted_secret into v_secret from vault.decrypted_secrets ds where ds.name = 'notify_admin_secret';
  if v_url is null or v_secret is null then return; end if;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('kind', p_kind, 'id', p_id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', v_secret),
    timeout_milliseconds := 15000
  );
exception when others then
  raise warning 'admin_push_ping(%): %', p_kind, sqlerrm;
end;
$$;
revoke all on function public.admin_push_ping(text, text) from public, anon, authenticated;

-- 5. triggers -------------------------------------------------------------------------------------------------
create or replace function public.admin_push_after_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_table_name = 'inquiries' then
    if new.type = 'contact' then perform public.admin_push_ping('inquiry', new.id::text); end if;
  elsif tg_table_name = 'site_bookings' then
    perform public.admin_push_ping('booking', new.id::text);
  elsif tg_table_name = 'assessment_submissions' then
    perform public.admin_push_ping('assessment', new.submission_id::text);
  end if;
  return null;
end;
$$;
revoke all on function public.admin_push_after_insert() from public, anon, authenticated;

drop trigger if exists admin_push_inquiry on public.inquiries;
create trigger admin_push_inquiry after insert on public.inquiries
  for each row execute function public.admin_push_after_insert();
drop trigger if exists admin_push_booking on public.site_bookings;
create trigger admin_push_booking after insert on public.site_bookings
  for each row execute function public.admin_push_after_insert();
drop trigger if exists admin_push_assessment on public.assessment_submissions;
create trigger admin_push_assessment after insert on public.assessment_submissions
  for each row execute function public.admin_push_after_insert();

-- 6. counts for the badge and the evening wins (Dhaka calendar; weeks start Monday) ------------------------
create or replace function public.admin_push_stats()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with l as (select now() at time zone 'Asia/Dhaka' as t),
  b as (
    select date_trunc('day', l.t) as d0, date_trunc('week', l.t) as w0, date_trunc('month', l.t) as m0,
           date_trunc('day', l.t) at time zone 'Asia/Dhaka' as d0z,
           date_trunc('week', l.t) at time zone 'Asia/Dhaka' as w0z,
           date_trunc('month', l.t) at time zone 'Asia/Dhaka' as m0z
    from l
  )
  select jsonb_build_object(
    'today', to_char(b.d0, 'YYYY-MM-DD'),
    'week', to_char(b.w0, 'YYYY-MM-DD'),
    'month', to_char(b.m0, 'YYYY-MM'),
    'tests_week', (select count(*) from public.assessment_submissions s where s.submitted_at >= b.w0z),
    'tests_month', (select count(*) from public.assessment_submissions s where s.submitted_at >= b.m0z),
    'best_prev_month', coalesce((select max(x.n) from (
        select count(*) as n from public.assessment_submissions s
        where s.submitted_at < b.m0z
        group by date_trunc('month', s.submitted_at at time zone 'Asia/Dhaka')) x), 0),
    'booked_week', (select count(*) from public.site_bookings k where k.status in ('confirmed', 'completed') and k.created_at >= b.w0z),
    'arrived_today', (select count(*) from public.inquiries i where i.type = 'contact' and i.created_at >= b.d0z)
                   + (select count(*) from public.site_bookings k where k.created_at >= b.d0z),
    'open_now', (select count(*) from public.inquiries i where i.type = 'contact' and i.status = 'new')
              + (select count(*) from public.site_bookings k where k.status in ('pending_approval', 'reschedule_requested'))
  )
  from b;
$$;
revoke all on function public.admin_push_stats() from public, anon, authenticated;
grant execute on function public.admin_push_stats() to service_role;

-- 7. every 15 minutes -------------------------------------------------------------------------------------------
do $$ begin
  if to_regnamespace('cron') is not null then
    perform cron.schedule('thriveabl-admin-push-sweep', '*/15 * * * *', $c$select public.admin_push_ping('sweep', null)$c$);
  end if;
end $$;
