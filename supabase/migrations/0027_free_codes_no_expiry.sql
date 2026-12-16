-- 0027: free Life Audit codes never expire, and cancelling before the session gives the code back.
--
-- Majedul, 16 Dec 2026: "Code is not going to expire but the booking will expire along with the code
-- if user misses. They can use it if they cancel before session." Codes already handed out lose their
-- 7-day limit too.
--
--   * promo_codes.expires_at becomes optional: NULL = never expires. Every existing check already
--     treats NULL as "not expired" (`null <= now()` is not true), so check_promo_code and
--     request_site_booking need no change. A date still ends a code if one is ever set.
--   * Codes not yet used lose their end date, including ones whose 7 days already ran out.
--   * A booking made with a code that is cancelled (by the client or by Samir) BEFORE its start time
--     hands the code back: unused again, same code, same email. A missed session (no_show), a
--     completed one, or a cancellation after the start keeps the code spent.
--
-- Rollback: supabase/rollback/0027_free_codes_no_expiry.down.sql

-- ---- 1. codes never expire ------------------------------------------------------------------------
alter table public.promo_codes alter column expires_at drop not null;

comment on column public.promo_codes.expires_at
  is 'NULL = never expires (0027, Majedul 16 Dec 2026). A date still ends a code if one is ever set.';

update public.promo_codes set expires_at = null
 where status = 'unused' and expires_at is not null;

-- ---- 2. cancelled before the session: the code works again ----------------------------------------
create or replace function public.site_booking_return_code()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.promo_code is not null
     and new.status in ('cancelled_by_client', 'cancelled_by_admin')
     and old.status is distinct from new.status
     and new.starts_at > now() then
    -- Only if the code is still tied to THIS booking (it may already have been reused elsewhere).
    update public.promo_codes pc
       set status = 'unused', booking_ref = null
     where pc.code = new.promo_code
       and pc.status = 'redeemed'
       and pc.booking_ref = new.booking_reference;
    if found then
      insert into public.site_booking_events (booking_id, booking_reference, actor, action)
      values (new.id, new.booking_reference, auth.uid(), 'code_returned');
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.site_booking_return_code() from public, anon, authenticated;

drop trigger if exists site_booking_return_code on public.site_bookings;
create trigger site_booking_return_code
  after update of status on public.site_bookings
  for each row execute function public.site_booking_return_code();
