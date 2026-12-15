-- Rollback for 0025_report_email_alerts.sql.
-- Stops the failed-email alert, drops delivered_at (send times are lost) and puts the Life Audit back to 60 minutes (only if it is still 30).
-- Log rows of kind 'email_failed' are deleted first, or the old check constraint would refuse them.
drop trigger if exists admin_push_email_failed on public.assessment_submissions;
drop function if exists public.admin_push_after_email_failed();
delete from public.admin_push_log where kind = 'email_failed';
alter table public.admin_push_log drop constraint if exists admin_push_log_kind_check;
alter table public.admin_push_log add constraint admin_push_log_kind_check
  check (kind in ('inquiry','booking','assessment','nudge','digest','win','ping'));
drop index if exists public.assessment_submissions_email_sent_idx;
alter table public.assessment_submissions drop column if exists delivered_at;
update public.site_services set duration_minutes = 60 where slug = 'life-audit' and duration_minutes = 30;
