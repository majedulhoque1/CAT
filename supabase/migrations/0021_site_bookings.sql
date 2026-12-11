-- THRIVEabl final site · 0021 · real booking for the final site (Life Audit, Career Clarity Session).
-- Idempotent. Rollback: supabase/rollback/0021_site_bookings.down.sql
--
-- Why new tables instead of the kit's `bookings`: that table is the old CAT app's 30-minute
-- discovery-call calendar (date + time, unique per slot). The final site books 60-minute sessions
-- with an after-buffer, a notice period, an advance window and a free-code path. Mixing the two
-- shapes in one table would break the old app's unique index logic. The old app keeps its tables;
-- the new slot function still treats the old app's active bookings as busy, so one coach is never
-- double-booked across both.
--
-- Guarantees enforced here, not in the browser:
--   * No double booking: GiST exclusion on `blocked` (session + after-buffer) for active statuses.
--   * A slot must be one get_site_slots would offer (inside weekly hours or an "extra" window,
--     outside "unavailable" exceptions, after the notice period, inside the advance window).
--   * A free code is checked AND redeemed in the same transaction as the booking insert, under a
--     row lock: a code books exactly one free Life Audit.
--   * Online booking is 18+ only, needs consent, and is rate-limited to 3 requests per person per 24h
--     (+tags and Gmail dots folded), 20 new requests per hour site-wide and 40 future unreviewed
--     requests in total (status busy). Limits are checked under an advisory lock.
--   * Status changes follow a fixed transition table and are logged in site_booking_events.

-- ---- 1. services (server-side truth for what can be booked and for how long) --------------
create table if not exists public.site_services (
  slug                 text primary key,
  name                 text not null,
  duration_minutes     integer not null check (duration_minutes between 15 and 240),
  buffer_after_minutes integer not null default 15 check (buffer_after_minutes between 0 and 120),
  min_notice_hours     integer not null default 24 check (min_notice_hours between 0 and 336),
  max_advance_days     integer not null default 30 check (max_advance_days between 1 and 90),
  delivery_modes       text[] not null default array['online'],
  free_with_code       boolean not null default false,
  is_bookable          boolean not null default false,
  updated_at           timestamptz not null default now()
);

insert into public.site_services (slug, name, duration_minutes, buffer_after_minutes, min_notice_hours, max_advance_days, delivery_modes, free_with_code, is_bookable)
values
  ('life-audit',             'Life Audit',             60, 15, 24, 30, array['online'], true,  true),
  ('career-clarity-session', 'Career Clarity Session', 60, 15, 24, 30, array['online'], false, true)
on conflict (slug) do nothing;

-- ---- 2. weekly hours (Dhaka local time) + one-off exceptions --------------------------------
create table if not exists public.site_availability_rules (
  id          uuid primary key default gen_random_uuid(),
  weekday     integer not null check (weekday between 0 and 6),  -- 0 = Sunday
  start_local time not null,
  end_local   time not null,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  check (end_local > start_local)
);

-- Placeholder hours (the prototype's): Sat + Thu 10:00-13:00, Sun-Wed 16:00-20:00, Friday off.
-- Seeded once, only into an empty table, so hours an admin edits are never overwritten.
do $$
begin
  if not exists (select 1 from public.site_availability_rules) then
    insert into public.site_availability_rules (weekday, start_local, end_local)
    values (6, '10:00', '13:00'), (0, '16:00', '20:00'), (1, '16:00', '20:00'),
           (2, '16:00', '20:00'), (3, '16:00', '20:00'), (4, '10:00', '13:00');
  end if;
end $$;

create table if not exists public.site_availability_exceptions (
  id         uuid primary key default gen_random_uuid(),
  starts_at  timestamptz not null,
  ends_at    timestamptz not null,
  kind       text not null check (kind in ('unavailable', 'extra')),
  reason     text check (char_length(reason) <= 200),
  created_at timestamptz not null default now(),
  check (ends_at > starts_at)
);

-- ---- 3. bookings -----------------------------------------------------------------------------
create table if not exists public.site_bookings (
  id                  uuid primary key default gen_random_uuid(),
  booking_reference   text not null unique,
  service_slug        text not null references public.site_services(slug),
  starts_at           timestamptz not null,
  ends_at             timestamptz not null,
  blocked             tstzrange not null,           -- [starts_at, ends_at + buffer): what the calendar loses
  status              text not null default 'pending_approval'
                      check (status in ('pending_approval','confirmed','reschedule_requested',
                                        'cancelled_by_client','cancelled_by_admin','completed','no_show')),
  full_name           text not null check (char_length(full_name) between 1 and 120),
  email               text not null check (email = lower(email) and char_length(email) <= 254),
  phone               text check (char_length(phone) <= 40),
  client_timezone     text not null default 'Asia/Dhaka' check (char_length(client_timezone) <= 64),
  delivery_mode       text not null default 'online' check (delivery_mode in ('online','in_person')),
  intake              jsonb not null default '{}'::jsonb,
  consent             jsonb not null default '{}'::jsonb,
  promo_code          text references public.promo_codes(code) on delete set null,
  meeting_url         text check (char_length(meeting_url) <= 500),
  admin_notes         text check (char_length(admin_notes) <= 4000),
  cancellation_reason text check (char_length(cancellation_reason) <= 500),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  check (ends_at > starts_at),
  check (lower(blocked) = starts_at and upper(blocked) >= ends_at)
);

-- The double-booking guard. Ranges are half-open, so a session may start exactly when the
-- previous one's buffer ends.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'site_bookings_no_overlap') then
    alter table public.site_bookings
      add constraint site_bookings_no_overlap
      exclude using gist (blocked with &&)
      where (status in ('pending_approval','confirmed','reschedule_requested'));
  end if;
end $$;

create index if not exists site_bookings_starts_idx on public.site_bookings (starts_at);
create index if not exists site_bookings_email_created_idx on public.site_bookings (email, created_at);

drop trigger if exists trg_site_bookings_updated on public.site_bookings;
create trigger trg_site_bookings_updated before update on public.site_bookings
  for each row execute function public.set_updated_at();

-- ---- 4. status log + transition guard ------------------------------------------------------------
create table if not exists public.site_booking_events (
  id         bigint generated always as identity primary key,
  booking_id uuid references public.site_bookings(id) on delete set null,  -- NULL after erasure
  booking_reference text not null, -- kept after erasure (not PII), so the trail survives a delete
  actor      uuid,                 -- the admin's auth.uid(); NULL = the public booking form or a server job
  action     text not null,
  created_at timestamptz not null default now()
);
create index if not exists site_booking_events_booking_idx on public.site_booking_events (booking_id, created_at);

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

drop trigger if exists trg_site_bookings_guard on public.site_bookings;
create trigger trg_site_bookings_guard after insert on public.site_bookings
  for each row execute function public.site_booking_guard();
drop trigger if exists trg_site_bookings_guard_upd on public.site_bookings;
create trigger trg_site_bookings_guard_upd before update on public.site_bookings
  for each row execute function public.site_booking_guard();
drop trigger if exists trg_site_bookings_guard_del on public.site_bookings;
create trigger trg_site_bookings_guard_del before delete on public.site_bookings
  for each row execute function public.site_booking_guard();

-- Rate-limit key: one person behind name+tag@ and (Gmail) dotted variants counts once.
create or replace function public.site_email_key(p_email text)
returns text
language sql
immutable
set search_path = public
as $$
  select case
    when split_part(e, '@', 2) in ('gmail.com', 'googlemail.com')
      then replace(split_part(split_part(e, '@', 1), '+', 1), '.', '') || '@gmail.com'
    else split_part(split_part(e, '@', 1), '+', 1) || '@' || split_part(e, '@', 2)
  end
  from (select lower(trim(coalesce(p_email, ''))) as e) x;
$$;

-- ---- 5. RLS: admins only; the public uses the RPCs below ------------------------------------
alter table public.site_services                enable row level security;
alter table public.site_availability_rules      enable row level security;
alter table public.site_availability_exceptions enable row level security;
alter table public.site_bookings                enable row level security;
alter table public.site_booking_events          enable row level security;

revoke all on table public.site_services, public.site_availability_rules, public.site_availability_exceptions,
                    public.site_bookings, public.site_booking_events from anon, authenticated;

drop policy if exists site_services_admin on public.site_services;
create policy site_services_admin on public.site_services
  for all to authenticated
  using (public.has_role(auth.uid(), 'admin')) with check (public.has_role(auth.uid(), 'admin'));

drop policy if exists site_rules_admin on public.site_availability_rules;
create policy site_rules_admin on public.site_availability_rules
  for all to authenticated
  using (public.has_role(auth.uid(), 'admin')) with check (public.has_role(auth.uid(), 'admin'));

drop policy if exists site_exceptions_admin on public.site_availability_exceptions;
create policy site_exceptions_admin on public.site_availability_exceptions
  for all to authenticated
  using (public.has_role(auth.uid(), 'admin')) with check (public.has_role(auth.uid(), 'admin'));

drop policy if exists site_bookings_admin on public.site_bookings;
create policy site_bookings_admin on public.site_bookings
  for all to authenticated
  using (public.has_role(auth.uid(), 'admin')) with check (public.has_role(auth.uid(), 'admin'));

drop policy if exists site_booking_events_admin on public.site_booking_events;
create policy site_booking_events_admin on public.site_booking_events
  for select to authenticated
  using (public.has_role(auth.uid(), 'admin'));

-- Privileges the policies act on. Booking time, service, contact details and the code are never
-- editable from a browser: times move only through admin_reschedule_site_booking.
grant select on public.site_services to authenticated;
grant update (name, duration_minutes, buffer_after_minutes, min_notice_hours, max_advance_days, is_bookable)
  on public.site_services to authenticated;
grant select, insert, update, delete on public.site_availability_rules to authenticated;
grant select, insert, update, delete on public.site_availability_exceptions to authenticated;
grant select, delete on public.site_bookings to authenticated;
grant update (status, admin_notes, cancellation_reason, meeting_url) on public.site_bookings to authenticated;
grant select on public.site_booking_events to authenticated;

drop trigger if exists trg_site_services_updated on public.site_services;
create trigger trg_site_services_updated before update on public.site_services
  for each row execute function public.set_updated_at();

-- ---- 6. slots ----------------------------------------------------------------------------------
-- Internal: free start times for a service between two Dhaka dates. p_ignore lets an admin
-- reschedule treat the booking being moved as absent. Not callable by anon.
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

revoke all on function public.site_slots_internal(text, date, date, uuid) from public, anon, authenticated;
revoke all on function public.site_booking_guard() from public, anon, authenticated;

-- Public: free times only, no PII.
create or replace function public.get_site_slots(p_service text, p_from date, p_to date)
returns table(starts_at timestamptz, ends_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select * from public.site_slots_internal(p_service, p_from, p_to, null);
$$;

revoke all on function public.get_site_slots(text, date, date) from public;
grant execute on function public.get_site_slots(text, date, date) to anon, authenticated;

-- ---- 7. request_site_booking: the only way the public writes a booking -----------------------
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

revoke all on function public.request_site_booking(text, timestamptz, text, text, text, text, text, jsonb, boolean, boolean, text) from public;
grant execute on function public.request_site_booking(text, timestamptz, text, text, text, text, text, jsonb, boolean, boolean, text) to anon, authenticated;

-- ---- 8. admin: slots for a reschedule + the reschedule itself -----------------------------------
create or replace function public.admin_site_slots(p_booking uuid, p_from date, p_to date)
returns table(starts_at timestamptz, ends_at timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_slug text;
begin
  if not public.has_role(auth.uid(), 'admin') then return; end if;
  select b.service_slug into v_slug from public.site_bookings b where b.id = p_booking;
  if v_slug is null then return; end if;
  return query select * from public.site_slots_internal(v_slug, p_from, p_to, p_booking);
end;
$$;

revoke all on function public.admin_site_slots(uuid, date, date) from public, anon;
grant execute on function public.admin_site_slots(uuid, date, date) to authenticated;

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

revoke all on function public.admin_reschedule_site_booking(uuid, timestamptz) from public, anon;
grant execute on function public.admin_reschedule_site_booking(uuid, timestamptz) to authenticated;

comment on table public.site_bookings is
  'Final-site bookings (Life Audit, Career Clarity Session). Public writes only via request_site_booking; admins read/update status/notes/meeting link and reschedule via admin_reschedule_site_booking.';
