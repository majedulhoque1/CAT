-- Roll back 0021_site_bookings first: site_bookings.promo_code references promo_codes.
-- Rollback for 0020. Drops the promo codes table and the two added columns.
-- Run by hand; never place in supabase/migrations/.
drop function if exists public.check_promo_code(text, text);
drop table if exists public.promo_codes;
alter table public.assessment_submissions drop constraint if exists assessment_submissions_source_check;
alter table public.assessment_submissions drop column if exists is_adult;
alter table public.assessment_submissions drop column if exists source;
