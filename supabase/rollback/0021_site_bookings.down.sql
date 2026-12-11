-- Rollback for 0021_site_bookings.sql. Kept OUT of supabase/migrations on purpose.
-- DESTRUCTIVE: drops every final-site booking, availability rule and exception.
-- Export site_bookings first if any real booking exists. Promo codes are untouched
-- (a code redeemed by a dropped booking stays 'redeemed').
drop function if exists public.admin_reschedule_site_booking(uuid, timestamptz);
drop function if exists public.admin_site_slots(uuid, date, date);
drop function if exists public.request_site_booking(text, timestamptz, text, text, text, text, text, jsonb, boolean, boolean, text);
drop function if exists public.get_site_slots(text, date, date);
drop function if exists public.site_slots_internal(text, date, date, uuid);
drop table if exists public.site_booking_events;
drop table if exists public.site_bookings;
drop function if exists public.site_booking_guard();
drop function if exists public.site_email_key(text);
drop table if exists public.site_availability_exceptions;
drop table if exists public.site_availability_rules;
drop table if exists public.site_services;
