-- thriveABL · 0022 · AI cost per assessment.
-- Idempotent. Rollback: supabase/rollback/0022_ai_cost_tracking.down.sql
--
-- submit-assessment saves what each OpenRouter call cost (usage.cost, in USD, as OpenRouter
-- bills it) and its token counts. A call is billed even when its reply is rejected and the
-- fallback report is used, so the cost is saved on those rows too.
-- Rows from before this migration have no cost (null): OpenRouter's per-call cost was not kept.
--
-- admin_ai_cost_summary() gives the admin page its totals without shipping every row to the
-- browser. Admin only: it checks has_role() itself and anon cannot execute it.

alter table public.assessment_submissions
  add column if not exists llm_cost_usd          numeric(12,6) check (llm_cost_usd is null or llm_cost_usd >= 0),
  add column if not exists llm_prompt_tokens     integer       check (llm_prompt_tokens is null or llm_prompt_tokens >= 0),
  add column if not exists llm_completion_tokens integer       check (llm_completion_tokens is null or llm_completion_tokens >= 0);

create or replace function public.admin_ai_cost_summary()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_month_start timestamptz := date_trunc('month', now() at time zone 'Asia/Dhaka') at time zone 'Asia/Dhaka';
  v_result jsonb;
begin
  if auth.uid() is null or not public.has_role(auth.uid(), 'admin') then
    raise exception 'admin only' using errcode = '42501';
  end if;
  select jsonb_build_object(
    'total_usd',        coalesce(sum(s.llm_cost_usd), 0),
    'reports_costed',   count(s.llm_cost_usd),
    'avg_usd',          avg(s.llm_cost_usd),
    'month_usd',        coalesce(sum(s.llm_cost_usd) filter (where s.submitted_at >= v_month_start), 0),
    'month_reports',    count(s.llm_cost_usd) filter (where s.submitted_at >= v_month_start),
    'reports_uncosted', count(*) filter (where s.llm_cost_usd is null),
    'first_costed_at',  min(s.submitted_at) filter (where s.llm_cost_usd is not null)
  ) into v_result
  from public.assessment_submissions s;
  return v_result;
end;
$$;

revoke all on function public.admin_ai_cost_summary() from public, anon;
grant execute on function public.admin_ai_cost_summary() to authenticated;

notify pgrst, 'reload schema';
