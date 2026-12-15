-- 0026: paid booking on the final site, by manual bKash / Nagad / bank payment.
--
-- THRIVEabl has no trade licence yet, so no online gateway (SSLCommerz, bKash merchant API) can be
-- opened. Instead, at booking time:
--   1. request_site_booking holds the slot as 'pending_payment' for hold_minutes and returns a secret
--      payment_token plus the amount and where to pay.
--   2. The client pays in their bKash/Nagad app or by bank transfer and enters the transaction ID:
--      submit_site_payment records it in site_payments and moves the booking to 'payment_review'.
--   3. Samir checks his bKash app and taps "Received" (admin_verify_site_payment): payment 'verified',
--      booking 'confirmed'. "Not found": payment 'rejected', booking 'cancelled_by_admin'.
-- An abandoned hold expires (pg_cron every 5 minutes, and lazily inside request_site_booking), and a
-- client who pays a little late still gets the slot if nobody else took it.
--
-- Nothing changes on the live site until an admin sets a price, requires_payment and turns payments
-- on in site_payment_settings (enabled defaults to false). Free-code Life Audits never pay.
-- The model is gateway-ready: method 'gateway' is reserved for a future SSLCommerz/bKash API.
--
-- Forward-only. Rollback: supabase/rollback/0026_site_payments.down.sql

-- ---- 1. prices on services --------------------------------------------------------------------
alter table public.site_services add column if not exists price_amount integer;        -- minor units (poisha / cents)
alter table public.site_services add column if not exists currency text not null default 'BDT';
alter table public.site_services add column if not exists requires_payment boolean not null default false;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'site_services_price_check') then
    alter table public.site_services add constraint site_services_price_check
      check (price_amount is null or price_amount between 0 and 100000000);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'site_services_currency_check') then
    alter table public.site_services add constraint site_services_currency_check
      check (currency in ('BDT', 'USD'));
  end if;
end $$;
grant update (price_amount, currency, requires_payment) on public.site_services to authenticated;

-- ---- 2. where to pay (one row, admin-edited) ----------------------------------------------------
create table if not exists public.site_payment_settings (
  id            boolean primary key default true check (id),
  enabled       boolean not null default false,
  bkash_number  text check (char_length(bkash_number) <= 40),
  nagad_number  text check (char_length(nagad_number) <= 40),
  bank_details  text check (char_length(bank_details) <= 1000),
  instructions  text check (char_length(instructions) <= 1000),
  hold_minutes  integer not null default 30 check (hold_minutes between 10 and 240),
  confirm_hours integer not null default 12 check (confirm_hours between 1 and 72),
  updated_at    timestamptz not null default now()
);
insert into public.site_payment_settings (id) values (true) on conflict (id) do nothing;

alter table public.site_payment_settings enable row level security;
revoke all on public.site_payment_settings from anon, authenticated;
grant select, update (enabled, bkash_number, nagad_number, bank_details, instructions, hold_minutes, confirm_hours)
  on public.site_payment_settings to authenticated;
drop policy if exists site_payment_settings_admin on public.site_payment_settings;
create policy site_payment_settings_admin on public.site_payment_settings
  for all to authenticated
  using (public.has_role(auth.uid(), 'admin')) with check (public.has_role(auth.uid(), 'admin'));

drop trigger if exists trg_site_payment_settings_updated on public.site_payment_settings;
create trigger trg_site_payment_settings_updated before update on public.site_payment_settings
  for each row execute function public.set_updated_at();

-- ---- 3. bookings: amount, hold, token, new statuses --------------------------------------------
alter table public.site_bookings add column if not exists price_amount integer;
alter table public.site_bookings add column if not exists currency text;
alter table public.site_bookings add column if not exists hold_until timestamptz;
alter table public.site_bookings add column if not exists payment_token uuid;

alter table public.site_bookings drop constraint if exists site_bookings_status_check;
alter table public.site_bookings add constraint site_bookings_status_check
  check (status in ('pending_payment','payment_review','payment_expired',
                    'pending_approval','confirmed','reschedule_requested',
                    'cancelled_by_client','cancelled_by_admin','completed','no_show'));

-- The double-booking guard now also covers held and paid-waiting-for-check bookings. An expired
-- hold still blocks here until it is marked payment_expired (the sweep, or request_site_booking
-- just before it inserts).
alter table public.site_bookings drop constraint if exists site_bookings_no_overlap;
alter table public.site_bookings
  add constraint site_bookings_no_overlap
  exclude using gist (blocked with &&)
  where (status in ('pending_payment','payment_review','pending_approval','confirmed','reschedule_requested'));

create index if not exists site_bookings_hold_idx on public.site_bookings (hold_until) where status = 'pending_payment';

-- ---- 4. payments ------------------------------------------------------------------------------
create table if not exists public.site_payments (
  id                uuid primary key default gen_random_uuid(),
  booking_id        uuid references public.site_bookings(id) on delete set null,  -- NULL after erasure
  booking_reference text not null,
  amount            integer not null check (amount >= 0),
  currency          text not null check (currency in ('BDT', 'USD')),
  method            text not null check (method in ('bkash','nagad','rocket','bank_transfer','gateway')),
  trx_id            text not null check (char_length(trx_id) between 4 and 64),
  sender            text check (char_length(sender) <= 120),
  status            text not null default 'submitted' check (status in ('submitted','verified','rejected','refunded')),
  admin_note        text check (char_length(admin_note) <= 1000),
  verified_by       uuid,
  verified_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
-- One transaction can pay for one booking. A rejected one may be typed again (it was never accepted).
create unique index if not exists site_payments_trx_uniq on public.site_payments (method, upper(trx_id)) where status <> 'rejected';
create index if not exists site_payments_booking_idx on public.site_payments (booking_id);
create index if not exists site_payments_status_idx on public.site_payments (status, created_at);

drop trigger if exists trg_site_payments_updated on public.site_payments;
create trigger trg_site_payments_updated before update on public.site_payments
  for each row execute function public.set_updated_at();

alter table public.site_payments enable row level security;
revoke all on public.site_payments from anon, authenticated;
grant select, delete on public.site_payments to authenticated;
grant update (admin_note, status) on public.site_payments to authenticated;
drop policy if exists site_payments_admin on public.site_payments;
create policy site_payments_admin on public.site_payments
  for all to authenticated
  using (public.has_role(auth.uid(), 'admin')) with check (public.has_role(auth.uid(), 'admin'));

-- ---- 5. status transitions (0021's guard, with the payment states) -----------------------------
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
      when 'pending_payment'      then array['payment_review','payment_expired','confirmed','cancelled_by_admin','cancelled_by_client']
      -- a late payment revives an expired hold when the slot is still free
      when 'payment_expired'      then array['payment_review']
      when 'payment_review'       then array['confirmed','cancelled_by_admin','cancelled_by_client']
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
revoke all on function public.site_booking_guard() from public, anon, authenticated;

-- ---- 6. slots: a live hold or a payment being checked takes the time; an expired hold does not --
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
      where (b.status in ('payment_review','pending_approval','confirmed','reschedule_requested')
             or (b.status = 'pending_payment' and b.hold_until > now()))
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
revoke all on function public.site_slots_internal(text, date, date, uuid) from public, anon, authenticated;

-- ---- 7. public: services with prices, and where to pay ------------------------------------------
create or replace function public.get_site_services()
returns table(slug text, name text, duration_minutes integer, delivery_modes text[], free_with_code boolean,
              price_amount integer, currency text, requires_payment boolean)
language sql
stable
security definer
set search_path = public
as $$
  select s.slug, s.name, s.duration_minutes, s.delivery_modes, s.free_with_code,
         s.price_amount, s.currency,
         (s.requires_payment and coalesce(s.price_amount, 0) > 0
          and coalesce((select ps.enabled from public.site_payment_settings ps where ps.id), false)) as requires_payment
  from public.site_services s
  where s.is_bookable
  order by s.slug;
$$;
revoke all on function public.get_site_services() from public;
grant execute on function public.get_site_services() to anon, authenticated;

-- Internal: the public "where to pay" block, or null when payments are off.
create or replace function public.site_payment_info_internal()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case when ps.enabled then jsonb_strip_nulls(jsonb_build_object(
           'bkash_number',  nullif(trim(coalesce(ps.bkash_number, '')), ''),
           'nagad_number',  nullif(trim(coalesce(ps.nagad_number, '')), ''),
           'bank_details',  nullif(trim(coalesce(ps.bank_details, '')), ''),
           'instructions',  nullif(trim(coalesce(ps.instructions, '')), ''),
           'hold_minutes',  ps.hold_minutes,
           'confirm_hours', ps.confirm_hours)) end
  from public.site_payment_settings ps where ps.id;
$$;
revoke all on function public.site_payment_info_internal() from public, anon, authenticated;

-- ---- 8. request_site_booking: as 0021, plus the payment hold ------------------------------------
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
  v_blocked tstzrange;
  v_payinfo jsonb;
  v_pay     boolean;
  v_status  text;
  v_hold    timestamptz;
  v_token   uuid;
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
  v_blocked := tstzrange(p_starts_at, v_end + make_interval(mins => v_svc.buffer_after_minutes));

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
         where b.starts_at > now()
           and (b.status in ('pending_approval','payment_review')
                or (b.status = 'pending_payment' and b.hold_until > now()))) >= 40 then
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

  -- 6. pay now? Only for a priced service that asks for payment, with payments switched on, and
  --    never with a free code.
  v_payinfo := public.site_payment_info_internal();
  v_pay := v_code is null and v_svc.requires_payment and coalesce(v_svc.price_amount, 0) > 0
           and v_payinfo is not null;
  v_status := case when v_pay then 'pending_payment' else 'pending_approval' end;
  if v_pay then
    v_hold  := now() + make_interval(mins => (v_payinfo ->> 'hold_minutes')::int);
    v_token := gen_random_uuid();
  end if;

  -- 7. an abandoned hold on this time gives way (the sweep may not have run yet)
  update public.site_bookings b
     set status = 'payment_expired'
   where b.status = 'pending_payment' and b.hold_until <= now() and b.blocked && v_blocked;

  -- 8. insert; retry only on a reference collision
  for attempt in 1..5 loop
    v_ref := 'TB-';
    for i in 1..6 loop
      v_ref := v_ref || substr(v_alpha, 1 + floor(random() * length(v_alpha))::int, 1);
    end loop;
    begin
      insert into public.site_bookings (
        booking_reference, service_slug, starts_at, ends_at, blocked, status,
        full_name, email, phone, client_timezone, delivery_mode, intake, consent, promo_code,
        price_amount, currency, hold_until, payment_token)
      values (
        v_ref, v_svc.slug, p_starts_at, v_end, v_blocked, v_status,
        v_name, v_email, v_phone, v_ctz, v_mode, v_intake,
        jsonb_build_object('privacy', true, 'terms', true, 'policy_version', 'draft-0.1', 'at', now()),
        v_code,
        case when v_code is not null then 0 else v_svc.price_amount end,
        v_svc.currency, v_hold, v_token)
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

  return jsonb_strip_nulls(jsonb_build_object(
    'status', 'ok',
    'booking_reference', v_ref,
    'booking_status', v_status,
    'service', v_svc.slug,
    'starts_at', p_starts_at,
    'ends_at', v_end,
    'free', v_code is not null,
    'payment', case when v_pay then v_payinfo || jsonb_build_object(
                 'amount', v_svc.price_amount, 'currency', v_svc.currency,
                 'hold_until', v_hold, 'token', v_token) end
  ));
end;
$$;

revoke all on function public.request_site_booking(text, timestamptz, text, text, text, text, text, jsonb, boolean, boolean, text) from public;
grant execute on function public.request_site_booking(text, timestamptz, text, text, text, text, text, jsonb, boolean, boolean, text) to anon, authenticated;

-- ---- 9. submit_site_payment: the client hands in the transaction ID -----------------------------
-- Statuses returned: ok | not_found | expired_slot_lost (money recorded, Samir sorts it out) |
-- already_submitted | not_payable | invalid_input (field) | trx_used.
create or replace function public.submit_site_payment(
  p_reference text,
  p_token     uuid,
  p_method    text,
  p_trx_id    text,
  p_sender    text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b      public.site_bookings%rowtype;
  v_info   jsonb := public.site_payment_info_internal();
  v_method text := lower(trim(coalesce(p_method, '')));
  v_trx    text := upper(regexp_replace(coalesce(p_trx_id, ''), '\s', '', 'g'));
  v_sender text := nullif(trim(coalesce(p_sender, '')), '');
  v_status text;
begin
  if p_reference is null or p_token is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into v_b from public.site_bookings b
   where b.booking_reference = upper(trim(p_reference)) and b.payment_token = p_token
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_b.status = 'payment_review' then
    if exists (select 1 from public.site_payments p
               where p.booking_id = v_b.id and upper(p.trx_id) = v_trx and p.method = v_method) then
      return jsonb_build_object('status', 'ok', 'booking_status', 'payment_review');   -- a double tap
    end if;
    return jsonb_build_object('status', 'already_submitted');
  end if;
  if v_b.status not in ('pending_payment', 'payment_expired') then
    return jsonb_build_object('status', 'not_payable');
  end if;
  if exists (select 1 from public.site_payments p where p.booking_id = v_b.id and p.status = 'submitted') then
    return jsonb_build_object('status', 'already_submitted');
  end if;

  if v_info is null or v_method not in ('bkash', 'nagad', 'bank_transfer')
     or (v_method = 'bkash' and not (v_info ? 'bkash_number'))
     or (v_method = 'nagad' and not (v_info ? 'nagad_number'))
     or (v_method = 'bank_transfer' and not (v_info ? 'bank_details')) then
    return jsonb_build_object('status', 'invalid_input', 'field', 'method');
  end if;
  if v_trx !~ '^[A-Z0-9/-]{6,40}$' then
    return jsonb_build_object('status', 'invalid_input', 'field', 'trx_id');
  end if;
  if v_sender is not null and char_length(v_sender) > 120 then
    return jsonb_build_object('status', 'invalid_input', 'field', 'sender');
  end if;
  if exists (select 1 from public.site_payments p
             where p.method = v_method and upper(p.trx_id) = v_trx and p.status <> 'rejected') then
    return jsonb_build_object('status', 'trx_used');
  end if;

  -- the hold, or a late payment whose time is still free, becomes "payment to check"
  v_status := 'payment_review';
  begin
    update public.site_bookings set status = 'payment_review', hold_until = null where id = v_b.id;
  exception when exclusion_violation then
    v_status := 'expired_slot_lost';
  end;

  begin
    insert into public.site_payments (booking_id, booking_reference, amount, currency, method, trx_id, sender)
    values (v_b.id, v_b.booking_reference, coalesce(v_b.price_amount, 0), coalesce(v_b.currency, 'BDT'),
            v_method, v_trx, v_sender);
  exception when unique_violation then
    return jsonb_build_object('status', 'trx_used');
  end;

  if v_status = 'expired_slot_lost' then
    -- money arrived for a time someone else now has: Samir must hear about it (no status change
    -- fires the 0024 trigger here)
    if to_regprocedure('public.admin_push_ping(text,text)') is not null then
      execute 'select public.admin_push_ping($1, $2)' using 'booking', v_b.id::text;
    end if;
    return jsonb_build_object('status', 'expired_slot_lost', 'booking_reference', v_b.booking_reference);
  end if;
  return jsonb_build_object('status', 'ok', 'booking_status', 'payment_review',
                            'confirm_hours', (v_info ->> 'confirm_hours')::int);
end;
$$;
revoke all on function public.submit_site_payment(text, uuid, text, text, text) from public;
grant execute on function public.submit_site_payment(text, uuid, text, text, text) to anon, authenticated;

-- The booking page's resume after a reload: is my hold still alive?
create or replace function public.get_site_payment_state(p_reference text, p_token uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select jsonb_build_object('status', b.status, 'hold_until', b.hold_until,
                              'live', b.status = 'pending_payment' and b.hold_until > now())
    from public.site_bookings b
    where b.booking_reference = upper(trim(coalesce(p_reference, ''))) and b.payment_token = p_token
  ), jsonb_build_object('status', 'not_found'));
$$;
revoke all on function public.get_site_payment_state(text, uuid) from public;
grant execute on function public.get_site_payment_state(text, uuid) to anon, authenticated;

-- "Choose a different time": the client lets go of their own hold, so the time is free at once.
create or replace function public.cancel_site_payment_hold(p_reference text, p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_id uuid;
begin
  update public.site_bookings b
     set status = 'cancelled_by_client', hold_until = null, cancellation_reason = 'Chose another time before paying'
   where b.booking_reference = upper(trim(coalesce(p_reference, ''))) and b.payment_token = p_token
     and b.status = 'pending_payment'
  returning b.id into v_id;
  return jsonb_build_object('status', case when v_id is null then 'not_found' else 'ok' end);
end;
$$;
revoke all on function public.cancel_site_payment_hold(text, uuid) from public;
grant execute on function public.cancel_site_payment_hold(text, uuid) to anon, authenticated;

-- ---- 10. admin: received / not found ------------------------------------------------------------
create or replace function public.admin_verify_site_payment(p_payment uuid, p_ok boolean, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_p    public.site_payments%rowtype;
  v_b    public.site_bookings%rowtype;
  v_note text := nullif(trim(coalesce(p_note, '')), '');
begin
  if not public.has_role(auth.uid(), 'admin') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_ok is null or (v_note is not null and char_length(v_note) > 500) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select * into v_p from public.site_payments p where p.id = p_payment for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_p.status <> 'submitted' then
    return jsonb_build_object('status', 'already_done', 'payment_status', v_p.status);
  end if;
  select * into v_b from public.site_bookings b where b.id = v_p.booking_id for update;

  if p_ok then
    update public.site_payments
       set status = 'verified', verified_by = auth.uid(), verified_at = now(), admin_note = coalesce(v_note, admin_note)
     where id = p_payment;
    if found and v_b.status in ('payment_review', 'pending_payment') then
      update public.site_bookings set status = 'confirmed', hold_until = null where id = v_b.id;
    end if;
  else
    update public.site_payments
       set status = 'rejected', verified_by = auth.uid(), verified_at = now(), admin_note = coalesce(v_note, admin_note)
     where id = p_payment;
    if v_b.id is not null and v_b.status in ('payment_review', 'pending_payment') then
      update public.site_bookings
         set status = 'cancelled_by_admin', hold_until = null,
             cancellation_reason = coalesce(v_note, 'Payment not found')
       where id = v_b.id;
    end if;
  end if;

  return jsonb_build_object('status', 'ok',
    'payment_status', case when p_ok then 'verified' else 'rejected' end,
    'booking_status', (select b.status from public.site_bookings b where b.id = v_p.booking_id));
end;
$$;
revoke all on function public.admin_verify_site_payment(uuid, boolean, text) from public, anon;
grant execute on function public.admin_verify_site_payment(uuid, boolean, text) to authenticated;

-- Rescheduling is also fine while a payment is being checked (0021's function, one status added).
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
  if not found or v_b.status not in ('payment_review','pending_approval','confirmed','reschedule_requested') then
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
revoke all on function public.admin_reschedule_site_booking(uuid, timestamptz) from public, anon;
grant execute on function public.admin_reschedule_site_booking(uuid, timestamptz) to authenticated;

-- ---- 11. expire abandoned holds ------------------------------------------------------------------
create or replace function public.expire_site_payment_holds()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_n integer;
begin
  update public.site_bookings b set status = 'payment_expired'
   where b.status = 'pending_payment' and b.hold_until <= now();
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke all on function public.expire_site_payment_holds() from public, anon, authenticated;

do $$ begin
  if to_regnamespace('cron') is not null then
    perform cron.schedule('thriveabl-expire-payment-holds', '*/5 * * * *', $c$select public.expire_site_payment_holds()$c$);
  end if;
end $$;

-- ---- 12. phone alerts (0024): a hold is not news; a payment to check is ---------------------------
-- Only when 0024 is installed. A new 'pending_payment' row no longer pings; the move to
-- 'payment_review' does (notify-admin shows it as a booking).
do $$ begin
  if to_regprocedure('public.admin_push_ping(text,text)') is not null then
    execute $f$
      create or replace function public.admin_push_after_insert()
      returns trigger
      language plpgsql
      security definer
      set search_path = public
      as $b$
      begin
        if tg_table_name = 'inquiries' then
          if new.type = 'contact' then perform public.admin_push_ping('inquiry', new.id::text); end if;
        elsif tg_table_name = 'site_bookings' then
          if new.status <> 'pending_payment' then perform public.admin_push_ping('booking', new.id::text); end if;
        elsif tg_table_name = 'assessment_submissions' then
          perform public.admin_push_ping('assessment', new.submission_id::text);
        end if;
        return null;
      end;
      $b$;
    $f$;

    execute $f$
      create or replace function public.admin_push_after_payment()
      returns trigger
      language plpgsql
      security definer
      set search_path = public
      as $b$
      begin
        if new.status = 'payment_review' and old.status is distinct from 'payment_review' then
          perform public.admin_push_ping('booking', new.id::text);
        end if;
        return null;
      end;
      $b$;
    $f$;
    revoke all on function public.admin_push_after_payment() from public, anon, authenticated;

    drop trigger if exists admin_push_payment on public.site_bookings;
    create trigger admin_push_payment after update of status on public.site_bookings
      for each row execute function public.admin_push_after_payment();
  end if;
end $$;

comment on table public.site_payments is
  'Manual (bKash/Nagad/bank) payments for final-site bookings, one row per transaction ID the client typed. Public writes only via submit_site_payment; admins verify via admin_verify_site_payment. No card data.';
comment on table public.site_payment_settings is
  'Where clients pay (bKash/Nagad numbers, bank details), how long a slot is held and whether paid booking is on. Read publicly only through request_site_booking''s reply.';
