-- Rollback for 0024_admin_push.sql. Stops all admin phone notifications.
-- Leaves pg_net installed (harmless, other features may use it) and the Vault secrets
-- notify_admin_url / notify_admin_secret in place (delete them in the dashboard if wanted).
do $$ begin
  if to_regnamespace('cron') is not null and exists (select 1 from cron.job where jobname = 'thriveabl-admin-push-sweep') then
    perform cron.unschedule('thriveabl-admin-push-sweep');
  end if;
end $$;
drop trigger if exists admin_push_inquiry on public.inquiries;
drop trigger if exists admin_push_booking on public.site_bookings;
drop trigger if exists admin_push_assessment on public.assessment_submissions;
drop function if exists public.admin_push_after_insert();
drop function if exists public.admin_push_ping(text, text);
drop function if exists public.admin_push_stats();
drop function if exists public.admin_push_save(text, text, text, jsonb, integer, integer, text);
drop function if exists public.admin_push_remove(text);
drop table if exists public.admin_push_log;
drop table if exists public.admin_push_subscriptions;
