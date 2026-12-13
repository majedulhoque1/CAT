-- Rollback for 0022_ai_cost_tracking.sql. Drops the recorded AI costs (they cannot be recovered).
drop function if exists public.admin_ai_cost_summary();
alter table public.assessment_submissions
  drop column if exists llm_cost_usd,
  drop column if exists llm_prompt_tokens,
  drop column if exists llm_completion_tokens;
notify pgrst, 'reload schema';
