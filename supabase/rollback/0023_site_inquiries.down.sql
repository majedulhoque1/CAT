-- Rollback for 0023_site_inquiries.sql. Restores 0008's direct anon insert. Keeps the rows.
-- admin_notes is dropped only if empty everywhere, so no note Samir wrote is lost.
drop function if exists public.submit_inquiry(text, text, text, text, text, text, boolean, text, text);
drop policy if exists inquiries_admin_delete on public.inquiries;
grant insert on public.inquiries to anon, authenticated;
drop policy if exists inquiries_anon_insert on public.inquiries;
create policy inquiries_anon_insert on public.inquiries
  for insert to anon, authenticated with check (true);
do $$ begin
  if not exists (select 1 from public.inquiries where admin_notes is not null) then
    alter table public.inquiries drop constraint if exists inquiries_admin_notes_len;
    alter table public.inquiries drop column if exists admin_notes;
  end if;
end $$;
