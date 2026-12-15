-- 0025: a failed report email alerts the admin's phone; the Life Audit becomes 30 minutes.
-- Decisions: Majedul, 2026-12-15 (CAT results page: report emailed, code with a one-tap booking link).
--   1. admin_push_log accepts the kind 'email_failed'.
--   2. When a website result's email_status turns 'failed', notify-admin is called (same path as 0024:
--      Vault secrets + pg_net, never blocks the update). A switched-off email is recorded as 'skipped',
--      not 'failed', so it raises nothing.
--   3. assessment_submissions.delivered_at: when the report email went out. The send code has always
--      written it, but the column never existed, so a successful send could not have been recorded.
--      Also feeds the one-email-per-address-per-day rule.
--   4. Life Audit: 60 -> 30 minutes. Only if it is still 60, so an edit Samir made later is never overwritten.
-- Needs 0024. Rollback: supabase/rollback/0025_report_email_alerts.down.sql

-- 1. new alert kind -------------------------------------------------------------------------------------------
alter table public.admin_push_log drop constraint if exists admin_push_log_kind_check;
alter table public.admin_push_log add constraint admin_push_log_kind_check
  check (kind in ('inquiry','booking','assessment','nudge','digest','win','ping','email_failed'));

-- 2. alert on a failed report email ---------------------------------------------------------------------------
create or replace function public.admin_push_after_email_failed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.email_status = 'failed'
     and old.email_status is distinct from 'failed'
     and new.source = 'thriveabl_site' then
    perform public.admin_push_ping('email_failed', new.submission_id::text);
  end if;
  return null;
end;
$$;
revoke all on function public.admin_push_after_email_failed() from public, anon, authenticated;

drop trigger if exists admin_push_email_failed on public.assessment_submissions;
create trigger admin_push_email_failed after update of email_status on public.assessment_submissions
  for each row execute function public.admin_push_after_email_failed();

-- 3. when the report email went out ------------------------------------------------------------------------
alter table public.assessment_submissions add column if not exists delivered_at timestamptz;
create index if not exists assessment_submissions_email_sent_idx
  on public.assessment_submissions (gmail, delivered_at) where email_status = 'sent';

-- 4. Life Audit is 30 minutes ----------------------------------------------------------------------------------
update public.site_services set duration_minutes = 30 where slug = 'life-audit' and duration_minutes = 60;
