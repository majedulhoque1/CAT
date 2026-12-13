-- 0023: the THRIVEabl website's Contact form writes to public.inquiries through one checked function.
--
-- Until now the Contact page saved messages only in the visitor's own browser, so none reached Samir.
-- This migration:
--   1. adds submit_inquiry(...) for anon: validation, a honeypot field, and limits
--      (3 messages per email per 24 hours, with +tags and Gmail dots folded by site_email_key() from 0021;
--      30 messages per hour site-wide). Limits are checked under an advisory lock.
--   2. closes direct anon/authenticated INSERT on inquiries (0008 allowed it with no limits at all).
--      The old CAT app never wrote to this table, so nothing else depends on that grant.
--   3. adds admin_notes (Samir's private notes) and an admin DELETE policy (0008 granted delete but had
--      no policy, so erasing a message on request was impossible).
-- Forward-only. Rollback: supabase/rollback/0023_site_inquiries.down.sql

-- 1. columns -----------------------------------------------------------------------------------------
alter table public.inquiries add column if not exists admin_notes text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'inquiries_admin_notes_len') then
    alter table public.inquiries add constraint inquiries_admin_notes_len check (admin_notes is null or char_length(admin_notes) <= 4000);
  end if;
end $$;
create index if not exists inquiries_created_at_idx on public.inquiries (created_at desc);

-- 2. close direct inserts ------------------------------------------------------------------------------
drop policy if exists inquiries_anon_insert on public.inquiries;
revoke insert on public.inquiries from anon, authenticated;

-- 3. admin delete ----------------------------------------------------------------------------------------
drop policy if exists inquiries_admin_delete on public.inquiries;
create policy inquiries_admin_delete on public.inquiries
  for delete to authenticated using (public.has_role(auth.uid(), 'admin'));

-- 4. the Contact form ------------------------------------------------------------------------------------
-- Returns {status: ok | invalid | rate_limited}. invalid also carries field: name | email | message | consent.
-- p_website is a honeypot: people never see or fill it, so a value means a bot. The bot is told "ok" and
-- nothing is stored.
create or replace function public.submit_inquiry(
  p_name text, p_email text, p_phone text, p_message text,
  p_topic text, p_who text, p_consent boolean, p_website text default null, p_source text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_phone text := nullif(btrim(coalesce(p_phone, '')), '');
  v_message text := btrim(coalesce(p_message, ''));
  v_topic text := nullif(left(btrim(coalesce(p_topic, '')), 80), '');
  v_who text := case when p_who in ('self', 'guardian') then p_who else 'self' end;
begin
  if nullif(btrim(coalesce(p_website, '')), '') is not null then
    return jsonb_build_object('status', 'ok');
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 120 then
    return jsonb_build_object('status', 'invalid', 'field', 'name');
  end if;
  if char_length(v_email) > 254 or v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then
    return jsonb_build_object('status', 'invalid', 'field', 'email');
  end if;
  if v_phone is not null and (char_length(v_phone) > 40 or v_phone !~ '^[0-9+()\-\s.]+$') then
    return jsonb_build_object('status', 'invalid', 'field', 'phone');
  end if;
  if char_length(v_message) < 10 or char_length(v_message) > 4000 then
    return jsonb_build_object('status', 'invalid', 'field', 'message');
  end if;
  if coalesce(p_consent, false) is not true then
    return jsonb_build_object('status', 'invalid', 'field', 'consent');
  end if;

  perform pg_advisory_xact_lock(hashtext('public.submit_inquiry'));
  if (select count(*) from public.inquiries i
      where public.site_email_key(i.email) = public.site_email_key(v_email)
        and i.created_at > now() - interval '24 hours') >= 3 then
    return jsonb_build_object('status', 'rate_limited');
  end if;
  if (select count(*) from public.inquiries i where i.created_at > now() - interval '1 hour') >= 30 then
    return jsonb_build_object('status', 'rate_limited');
  end if;

  insert into public.inquiries (type, name, email, phone, message, language, status, details)
  values ('contact', v_name, v_email, v_phone, v_message, 'en', 'new',
          jsonb_strip_nulls(jsonb_build_object(
            'topic', v_topic, 'who', v_who, 'consent_at', now(),
            'source', nullif(left(btrim(coalesce(p_source, '')), 120), ''))));
  return jsonb_build_object('status', 'ok');
end;
$$;

revoke all on function public.submit_inquiry(text, text, text, text, text, text, boolean, text, text) from public;
grant execute on function public.submit_inquiry(text, text, text, text, text, text, boolean, text, text) to anon, authenticated;
