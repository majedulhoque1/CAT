-- Rollback for 0026_site_payments.sql. Run by hand only (never from supabase/migrations/).
-- Paid bookings that are still open become cancelled_by_admin, expired holds cancelled_by_client;
-- the payment records are dropped, so EXPORT site_payments FIRST if any money was taken.
-- The functions 0026 replaced are restored verbatim from 0021 and 0024.

select cron.unschedule('thriveabl-expire-payment-holds')
 where to_regnamespace('cron') is not null
   and exists (select 1 from cron.job where jobname = 'thriveabl-expire-payment-holds');

drop trigger if exists admin_push_payment on public.site_bookings;
drop function if exists public.admin_push_after_payment();
drop function if exists public.expire_site_payment_holds();
drop function if exists public.admin_verify_site_payment(uuid, boolean, text);
drop function if exists public.get_site_payment_state(text, uuid);
drop function if exists public.cancel_site_payment_hold(text, uuid);
drop function if exists public.submit_site_payment(text, uuid, text, text, text);
drop function if exists public.get_site_services();
drop function if exists public.site_payment_info_internal();
drop table if exists public.site_payments;
drop table if exists public.site_payment_settings;

-- statuses 0021 does not know (the guard allows these moves today)
alter table public.site_bookings disable trigger trg_site_bookings_guard_upd;
update public.site_bookings set status = 'cancelled_by_admin',  cancellation_reason = coalesce(cancellation_reason, 'Payments switched off')
 where status in ('pending_payment', 'payment_review');
update public.site_bookings set status = 'cancelled_by_client', cancellation_reason = coalesce(cancellation_reason, 'Payment hold expired')
 where status = 'payment_expired';
alter table public.site_bookings enable trigger trg_site_bookings_guard_upd;

alter table public.site_bookings drop constraint if exists site_bookings_no_overlap;
alter table public.site_bookings
  add constraint site_bookings_no_overlap
  exclude using gist (blocked with &&)
  where (status in ('pending_approval','confirmed','reschedule_requested'));
alter table public.site_bookings drop constraint if exists site_bookings_status_check;
alter table public.site_bookings add constraint site_bookings_status_check
  check (status in ('pending_approval','confirmed','reschedule_requested',
                    'cancelled_by_client','cancelled_by_admin','completed','no_show'));
drop index if exists public.site_bookings_hold_idx;
alter table public.site_bookings drop column if exists payment_token;
alter table public.site_bookings drop column if exists hold_until;
alter table public.site_bookings drop column if exists currency;
alter table public.site_bookings drop column if exists price_amount;

revoke update (price_amount, currency, requires_payment) on public.site_services from authenticated;
alter table public.site_services drop constraint if exists site_services_price_check;
alter table public.site_services drop constraint if exists site_services_currency_check;
alter table public.site_services drop column if exists requires_payment;
alter table public.site_services drop column if exists currency;
alter table public.site_services drop column if exists price_amount;

-- ---- 0021 functions, verbatim ----
create or replace function public.site_booking_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_allowed text[];
  v_actor   uuid := case when public.has_role(auth.uid(), 'admin') then auth.uid() end;
begin
  if tg_op = 'INSERT' then
    insert into public.site_booking_events (booking_id, booking_reference, actor, action)
    values (new.id, new.booking_reference, v_actor, 'created:' || new.status);
    return new;
  end if;

  if tg_op = 'DELETE' then
    insert into public.site_booking_events (booking_id, booking_reference, actor, action)
    values (old.id, old.booking_reference, v_actor, 'erased');
    return old;
  end if;

  if new.status is distinct from old.status then
    v_allowed := case old.status
      when 'pending_approval'     then array['confirmed','cancelled_by_admin','cancelled_by_client']
      when 'confirmed'            then array['reschedule_requested','cancelled_by_client','cancelled_by_admin','completed','no_show']
      when 'reschedule_requested' then array['confirmed','cancelled_by_client','cancelled_by_admin']
      else array[]::text[]
    end;
    if not (new.status = any(v_allowed)) then
      raise exception 'site_bookings: cannot move a booking from % to %', old.status, new.status
        using errcode = 'check_violation';
    end if;
    insert into public.site_booking_events (booking_id, booking_reference, actor, action)
    values (new.id, new.booking_reference, v_actor, 'status:' || old.status || '->' || new.status);
  end if;

  if new.starts_at is distinct from old.starts_at then
    insert into public.site_booking_events (booking_id, booking_reference, actor, action)
    values (new.id, new.booking_reference, v_actor, 'rescheduled:' || old.starts_at::text || '->' || new.starts_at::text);
  end if;

  if new.admin_notes is distinct from old.admin_notes then
    insert into public.site_booking_events (booking_id, booking_reference, actor, action)
    values (new.id, new.booking_reference, v_actor, 'notes_edited');
  end if;
  if new.meeting_url is distinct from old.meeting_url then
    insert into public.site_booking_events (booking_id, booking_reference, actor, action)
    values (new.id, new.booking_reference, v_actor, 'meeting_link_' || case when new.meeting_url is null then 'removed' else 'set' end);
  end if;
  return new;
end;
$$;

create or replace function public.site_slots_internal(p_service text, p_from date, p_to date, p_ignore uuid default null)
returns table(starts_at timestamptz, ends_at timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_tz    text := public.kit_timezone();
  v_svc   public.site_services%rowtype;
  v_today date := (now() at time zone public.kit_timezone())::date;
  v_from  date;
  v_to    date;
  v_dur   interval;
  v_buf   interval;
begin
  select * into v_svc from public.site_services s where s.slug = p_service and s.is_bookable;
  if not found or p_from is null or p_to is null or p_to < p_from or (p_to - p_from) > 62 then
    return;
  end if;

  v_from := greatest(p_from, v_today);
  v_to   := least(p_to, v_today + v_svc.max_advance_days);
  if v_to < v_from then return; end if;
  v_dur := make_interval(mins => v_svc.duration_minutes);
  v_buf := make_interval(mins => v_svc.buffer_after_minutes);

  return query
  with days as (
    select g::date as d from generate_series(v_from, v_to, interval '1 day') g
  ),
  windows as (
    select ((dd.d + r.start_local) at time zone v_tz) as ws,
           ((dd.d + r.end_local)   at time zone v_tz) as we
    from days dd
    join public.site_availability_rules r
      on r.is_active and r.weekday = extract(dow from dd.d)::int
    union all
    select greatest(x.starts_at, (v_from::timestamp at time zone v_tz)),
           least(x.ends_at, ((v_to + 1)::timestamp at time zone v_tz))
    from public.site_availability_exceptions x
    where x.kind = 'extra'
      and x.ends_at   > (v_from::timestamp at time zone v_tz)
      and x.starts_at < ((v_to + 1)::timestamp at time zone v_tz)
  ),
  candidates as (
    select distinct gs as s
    from windows w
    cross join lateral generate_series(w.ws, w.we - v_dur, interval '30 minutes') gs
    where w.we - w.ws >= v_dur
  )
  select c.s, c.s + v_dur
  from candidates c
  where c.s >= now() + make_interval(hours => v_svc.min_notice_hours)
    and c.s <  ((v_today + v_svc.max_advance_days + 1)::timestamp at time zone v_tz)
    and not exists (
      select 1 from public.site_bookings b
      where b.status in ('pending_approval','confirmed','reschedule_requested')
        and (p_ignore is null or b.id <> p_ignore)
        and b.blocked && tstzrange(c.s, c.s + v_dur + v_buf)
    )
    and not exists (
      select 1 from public.site_availability_exceptions x
      where x.kind = 'unavailable'
        and tstzrange(x.starts_at, x.ends_at) && tstzrange(c.s, c.s + v_dur + v_buf)
    )
    -- the old CAT app's discovery calls (30 min, Dhaka date + time) share the coach's day
    and not exists (
      select 1 from public.bookings ob
      where ob.status in ('pending','confirmed')
        and tstzrange(((ob.date + ob.time) at time zone v_tz),
                      ((ob.date + ob.time) at time zone v_tz) + interval '30 minutes')
            && tstzrange(c.s, c.s + v_dur + v_buf)
    )
  order by c.s;
end;
$$;

create or replace function public.request_site_booking(
  p_service         text,
  p_starts_at       timestamptz,
  p_full_name       text,
  p_email           text,
  p_phone           text,
  p_client_timezone text,
  p_delivery_mode   text,
  p_intake          jsonb,
  p_is_adult        boolean,
  p_consent         boolean,
  p_promo_code      text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tz      text := public.kit_timezone();
  v_svc     public.site_services%rowtype;
  v_email   text := lower(trim(coalesce(p_email, '')));
  v_name    text := trim(coalesce(p_full_name, ''));
  v_phone   text := nullif(trim(coalesce(p_phone, '')), '');
  v_ctz     text := coalesce(nullif(trim(coalesce(p_client_timezone, '')), ''), v_tz);
  v_mode    text := coalesce(nullif(trim(coalesce(p_delivery_mode, '')), ''), 'online');
  v_code    text := nullif(upper(trim(coalesce(p_promo_code, ''))), '');
  v_promo   public.promo_codes%rowtype;
  v_day     date;
  v_intake  jsonb;
  v_ref     text;
  v_id      uuid;
  v_end     timestamptz;
  v_alpha   constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  i         int;
begin
  -- 1. input
  if p_is_adult is distinct from true then
    return jsonb_build_object('status', 'minor');
  end if;
  if p_consent is distinct from true then
    return jsonb_build_object('status', 'invalid_input', 'field', 'consent');
  end if;
  if char_length(v_name) not between 1 and 120 then
    return jsonb_build_object('status', 'invalid_input', 'field', 'full_name');
  end if;
  if char_length(v_email) > 254 or v_email !~ '^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$' then
    return jsonb_build_object('status', 'invalid_input', 'field', 'email');
  end if;
  if v_phone is not null and char_length(v_phone) > 40 then
    return jsonb_build_object('status', 'invalid_input', 'field', 'phone');
  end if;
  if char_length(v_ctz) > 64 then v_ctz := v_tz; end if;
  if p_intake is null or jsonb_typeof(p_intake) <> 'object'
     or coalesce(p_intake ->> 'situation', '') not in ('student','early_career','career_change','other')
     or char_length(trim(coalesce(p_intake ->> 'help_with', ''))) not between 1 and 800
     or char_length(coalesce(p_intake ->> 'why_now', '')) > 500
     or char_length(coalesce(p_intake ->> 'heard_from', '')) > 80
     or char_length(coalesce(p_intake ->> 'accessibility', '')) > 400 then
    return jsonb_build_object('status', 'invalid_input', 'field', 'intake');
  end if;
  -- keep only the known intake keys
  v_intake := jsonb_strip_nulls(jsonb_build_object(
    'situation',     p_intake ->> 'situation',
    'help_with',     trim(p_intake ->> 'help_with'),
    'why_now',       nullif(trim(coalesce(p_intake ->> 'why_now', '')), ''),
    'heard_from',    nullif(trim(coalesce(p_intake ->> 'heard_from', '')), ''),
    'accessibility', nullif(trim(coalesce(p_intake ->> 'accessibility', '')), '')
  ));

  -- 2. service + delivery mode
  select * into v_svc from public.site_services s where s.slug = p_service and s.is_bookable;
  if not found then
    return jsonb_build_object('status', 'not_bookable');
  end if;
  if not (v_mode = any(v_svc.delivery_modes)) then
    return jsonb_build_object('status', 'invalid_input', 'field', 'delivery_mode');
  end if;

  -- 3. the slot must be one we would offer right now
  if p_starts_at is null then
    return jsonb_build_object('status', 'invalid_slot');
  end if;
  v_day := (p_starts_at at time zone v_tz)::date;
  if not exists (select 1 from public.site_slots_internal(p_service, v_day, v_day, null) sl
                 where sl.starts_at = p_starts_at) then
    return jsonb_build_object('status', 'slot_taken');
  end if;
  v_end := p_starts_at + make_interval(mins => v_svc.duration_minutes);

  -- 4. limits. One request at a time passes this point, so a parallel burst cannot all
  --    read a low count (the lock is released when this transaction ends).
  perform pg_advisory_xact_lock(hashtext('public.request_site_booking'));
  if (select count(*) from public.site_bookings b
      where public.site_email_key(b.email) = public.site_email_key(v_email)
        and b.created_at > now() - interval '24 hours') >= 3 then
    return jsonb_build_object('status', 'rate_limited');
  end if;
  -- site-wide brakes: a script using many emails cannot fill the calendar (no captcha yet)
  if (select count(*) from public.site_bookings b
      where b.created_at > now() - interval '1 hour') >= 20
     or (select count(*) from public.site_bookings b
         where b.status = 'pending_approval' and b.starts_at > now()) >= 40 then
    return jsonb_build_object('status', 'busy');
  end if;

  -- 5. free code: locked, checked and (below) redeemed in this transaction
  if v_code is not null then
    if not v_svc.free_with_code then
      return jsonb_build_object('status', 'promo_invalid', 'reason', 'wrong_service');
    end if;
    select * into v_promo from public.promo_codes pc where pc.code = v_code for update;
    if not found then
      return jsonb_build_object('status', 'promo_invalid', 'reason', 'unknown');
    end if;
    if v_promo.status = 'redeemed' then
      return jsonb_build_object('status', 'promo_invalid', 'reason', 'used');
    end if;
    if v_promo.expires_at <= now() then
      return jsonb_build_object('status', 'promo_invalid', 'reason', 'expired');
    end if;
    if v_promo.service_slug <> v_svc.slug then
      return jsonb_build_object('status', 'promo_invalid', 'reason', 'wrong_service');
    end if;
    if v_promo.issued_to <> v_email then
      return jsonb_build_object('status', 'promo_invalid', 'reason', 'wrong_email');
    end if;
  end if;

  -- 6. insert; retry only on a reference collision
  for attempt in 1..5 loop
    v_ref := 'TB-';
    for i in 1..6 loop
      v_ref := v_ref || substr(v_alpha, 1 + floor(random() * length(v_alpha))::int, 1);
    end loop;
    begin
      insert into public.site_bookings (
        booking_reference, service_slug, starts_at, ends_at, blocked, status,
        full_name, email, phone, client_timezone, delivery_mode, intake, consent, promo_code)
      values (
        v_ref, v_svc.slug, p_starts_at, v_end,
        tstzrange(p_starts_at, v_end + make_interval(mins => v_svc.buffer_after_minutes)),
        'pending_approval',
        v_name, v_email, v_phone, v_ctz, v_mode, v_intake,
        jsonb_build_object('privacy', true, 'terms', true, 'policy_version', 'draft-0.1', 'at', now()),
        v_code)
      returning id into v_id;
      exit;
    exception
      when exclusion_violation then
        return jsonb_build_object('status', 'slot_taken');
      when unique_violation then
        if attempt = 5 then raise; end if;
    end;
  end loop;

  if v_code is not null then
    update public.promo_codes set status = 'redeemed', booking_ref = v_ref where code = v_code;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'booking_reference', v_ref,
    'booking_status', 'pending_approval',
    'service', v_svc.slug,
    'starts_at', p_starts_at,
    'ends_at', v_end,
    'free', v_code is not null
  );
end;
$$;

create or replace function public.admin_reschedule_site_booking(p_booking uuid, p_starts_at timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b   public.site_bookings%rowtype;
  v_svc public.site_services%rowtype;
  v_end timestamptz;
begin
  if not public.has_role(auth.uid(), 'admin') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  select * into v_b from public.site_bookings b where b.id = p_booking for update;
  if not found or v_b.status not in ('pending_approval','confirmed','reschedule_requested') then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into v_svc from public.site_services s where s.slug = v_b.service_slug;
  if p_starts_at is null or p_starts_at <= now() then
    return jsonb_build_object('status', 'invalid_slot');
  end if;
  v_end := p_starts_at + make_interval(mins => v_svc.duration_minutes);
  begin
    update public.site_bookings
       set starts_at = p_starts_at,
           ends_at   = v_end,
           blocked   = tstzrange(p_starts_at, v_end + make_interval(mins => v_svc.buffer_after_minutes)),
           status    = case when status = 'reschedule_requested' then 'confirmed' else status end
     where id = p_booking;
  exception when exclusion_violation then
    return jsonb_build_object('status', 'slot_taken');
  end;
  return jsonb_build_object('status', 'ok', 'starts_at', p_starts_at, 'ends_at', v_end);
end;
$$;

revoke all on function public.site_slots_internal(text, date, date, uuid) from public, anon, authenticated;
revoke all on function public.site_booking_guard() from public, anon, authenticated;
revoke all on function public.request_site_booking(text, timestamptz, text, text, text, text, text, jsonb, boolean, boolean, text) from public;
grant execute on function public.request_site_booking(text, timestamptz, text, text, text, text, text, jsonb, boolean, boolean, text) to anon, authenticated;
revoke all on function public.admin_reschedule_site_booking(uuid, timestamptz) from public, anon;
grant execute on function public.admin_reschedule_site_booking(uuid, timestamptz) to authenticated;

-- ---- 0024 push trigger function, verbatim (only when 0024 is installed) ----
do $do$ begin
  if to_regprocedure('public.admin_push_ping(text,text)') is not null then
    execute $f$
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
    $f$;
  end if;
end $do$;
