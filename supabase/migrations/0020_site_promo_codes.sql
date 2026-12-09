-- thriveABL · 0020 · final-site CAT: promo codes + submission source / age flag.
-- Idempotent.
--
-- The final THRIVEabl site posts CAT answers to submit-assessment and gets back
-- a free Life Audit code. Rules enforced here and in the edge function:
--   * One code per email, ever (issued_to is UNIQUE, stored lower-case).
--   * Under-18s are stored like everyone else but never get a code (the edge
--     function refuses to issue one when the request body says isAdult=false;
--     the database itself does not check the age flag).
--   * The code is never returned over HTTP: it is emailed to the address that
--     took the test. check_promo_code() below lets the booking flow validate a
--     code without exposing who it was issued to.
--   * No anon/authenticated grants: the table is written and read by the edge
--     function with the service role; admins read it through has_role().

-- ---- 1. submission source + age flag ----------------------------------------
alter table public.assessment_submissions
  add column if not exists source text not null default 'cat_app';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'assessment_submissions_source_check'
  ) then
    alter table public.assessment_submissions
      add constraint assessment_submissions_source_check
      check (source in ('cat_app','thriveabl_site'));
  end if;
end $$;

alter table public.assessment_submissions
  add column if not exists is_adult boolean;

comment on column public.assessment_submissions.source
  is 'cat_app = the CAT React app; thriveabl_site = the final THRIVEabl marketing site. Set once at insert.';
comment on column public.assessment_submissions.is_adult
  is 'Self-declared 18+ answer from the final site. NULL for cat_app rows (that app never asks). false = stored; the edge function issues no promo code (enforced there, not in the database).';

-- ---- 2. promo_codes ----------------------------------------------------------
create table if not exists public.promo_codes (
  id            uuid primary key default gen_random_uuid(),
  code          text not null unique,
  service_slug  text not null check (service_slug = 'life-audit'),
  source        text not null default 'cat' check (source = 'cat'),
  submission_id text references public.assessment_submissions(submission_id) on delete set null,
  issued_to     text not null check (issued_to = lower(issued_to)),
  status        text not null default 'unused' check (status in ('unused','redeemed')),
  booking_ref   text,
  sent_at       timestamptz,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null
);

comment on column public.promo_codes.sent_at
  is 'When an admin marked the code as sent by hand (used until automatic email exists). NULL = not marked.';

-- "One code per email, ever" is a database guarantee, not a hope.
create unique index if not exists promo_codes_issued_to_key
  on public.promo_codes (issued_to);

comment on table public.promo_codes
  is 'Free Life Audit codes issued by submit-assessment to final-site CAT takers. Service role inserts; admins read, mark sent/used and delete via has_role().';

alter table public.promo_codes enable row level security;

-- No policy for anon/authenticated, and no grants: default deny.
revoke all on table public.promo_codes from anon, authenticated;

drop policy if exists promo_codes_admin_select on public.promo_codes;
create policy promo_codes_admin_select on public.promo_codes
  for select to authenticated
  using (public.has_role(auth.uid(), 'admin'));

-- Admins (THRIVEabl site admin) may mark a code sent by hand, mark it used for a
-- booking they approved, or delete it on an erasure request. Nothing else: the
-- code, its owner and its expiry are never editable from a browser.
drop policy if exists promo_codes_admin_update on public.promo_codes;
create policy promo_codes_admin_update on public.promo_codes
  for update to authenticated
  using      (public.has_role(auth.uid(), 'admin'))
  with check (public.has_role(auth.uid(), 'admin'));

drop policy if exists promo_codes_admin_delete on public.promo_codes;
create policy promo_codes_admin_delete on public.promo_codes
  for delete to authenticated
  using (public.has_role(auth.uid(), 'admin'));

-- The policies above only take effect for a role that holds the privilege.
-- UPDATE is column-scoped, so even an admin session cannot rewrite code,
-- issued_to or expires_at.
grant select on table public.promo_codes to authenticated;
grant update (status, booking_ref, sent_at) on table public.promo_codes to authenticated;
grant delete on table public.promo_codes to authenticated;

-- ---- 3. check_promo_code: validate a code without leaking row data -----------
-- Anon-callable on purpose (the booking page checks a code before sign-in), so
-- it returns a state and nothing else: never issued_to, submission_id or any
-- other column. A mismatching email is reported as wrong_email only after the
-- code itself is known to be live, and the shape guard rejects junk cheaply.
create or replace function public.check_promo_code(p_code text, p_email text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code  text := upper(trim(coalesce(p_code, '')));
  v_email text := nullif(lower(trim(coalesce(p_email, ''))), '');
  v_row   public.promo_codes%rowtype;
begin
  if v_code !~ '^CAT-[A-Z0-9]{6}$' then
    return jsonb_build_object('state', 'unknown');
  end if;

  select * into v_row from public.promo_codes where promo_codes.code = v_code;
  if not found then
    return jsonb_build_object('state', 'unknown');
  end if;

  if v_row.status = 'redeemed' then
    return jsonb_build_object('state', 'used');
  end if;
  if v_row.expires_at <= now() then
    return jsonb_build_object('state', 'expired');
  end if;
  if v_email is not null and v_email <> v_row.issued_to then
    return jsonb_build_object('state', 'wrong_email');
  end if;

  return jsonb_build_object('state', 'valid', 'expires_at', v_row.expires_at, 'service_slug', v_row.service_slug);
end;
$$;

revoke all on function public.check_promo_code(text, text) from public;
grant execute on function public.check_promo_code(text, text) to anon, authenticated;
