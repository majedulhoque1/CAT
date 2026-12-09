-- thriveABL · 0020 · final-site CAT: promo codes + submission source / age flag.
-- Idempotent.
--
-- The final THRIVEabl site posts CAT answers to submit-assessment and gets back
-- a free Life Audit code. Rules enforced here and in the edge function:
--   * One code per email, ever (issued_to is UNIQUE, stored lower-case).
--   * Under-18s are stored like everyone else but never get a code (the edge
--     function checks assessment_submissions.is_adult before issuing).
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
  is 'Self-declared 18+ answer from the final site. NULL for cat_app rows (that app never asks). false = stored, no promo code.';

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
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null
);

-- "One code per email, ever" is a database guarantee, not a hope.
create unique index if not exists promo_codes_issued_to_key
  on public.promo_codes (issued_to);

comment on table public.promo_codes
  is 'Free Life Audit codes issued by submit-assessment to final-site CAT takers. Service-role writes only; admins read via has_role().';

alter table public.promo_codes enable row level security;

-- No policy for anon/authenticated, and no grants: default deny.
revoke all on table public.promo_codes from anon, authenticated;

drop policy if exists promo_codes_admin_select on public.promo_codes;
create policy promo_codes_admin_select on public.promo_codes
  for select to authenticated
  using (public.has_role(auth.uid(), 'admin'));

-- The policy above only takes effect for a role that can SELECT the table.
grant select on table public.promo_codes to authenticated;
