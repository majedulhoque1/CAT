-- Rollback for 0027_free_codes_no_expiry.sql. Run by hand only; never put this in migrations/.
--
-- Stops handing codes back on cancel, and makes expires_at required again. Codes that have no end
-- date get one 7 days from the rollback (the limit before 0027), so nobody's code dies on the spot.
-- Codes already handed back stay unused: undoing that would take a free session away from someone.

drop trigger if exists site_booking_return_code on public.site_bookings;
drop function if exists public.site_booking_return_code();

update public.promo_codes set expires_at = now() + interval '7 days'
 where expires_at is null;

alter table public.promo_codes alter column expires_at set not null;

comment on column public.promo_codes.expires_at is null;
