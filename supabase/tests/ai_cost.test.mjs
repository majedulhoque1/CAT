// Tests migration 0022 (AI cost per assessment) on PGlite with Supabase stand-ins.
// Run: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const migration = readFileSync(new URL('../migrations/0022_ai_cost_tracking.sql', here), 'utf8');
const rollback = readFileSync(new URL('../rollback/0022_ai_cost_tracking.down.sql', here), 'utf8');
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const q = async (sql, params) => (await db.query(sql, params)).rows;
async function throws(sql) { try { await db.query(sql); return null; } catch (e) { return e.message; } }

const ADMIN = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';

await db.exec(`
  create role anon nologin; create role authenticated nologin;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated;
  grant usage on schema public to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  create table public.user_roles (user_id uuid, role text);
  insert into public.user_roles values ('${ADMIN}', 'admin');
  create function public.has_role(u uuid, r text) returns boolean language sql stable security definer set search_path = public as $$ select exists (select 1 from public.user_roles where user_id = u and role = r) $$;
  create table public.assessment_submissions (id bigserial primary key, submission_id uuid default gen_random_uuid(), submitted_at timestamptz not null default now(), report_source text);
`);

await db.exec(migration);
ok(true, 'migration applies');
await db.exec(migration);
ok(true, 'migration re-applies (idempotent)');

const cols = (await q(`select column_name from information_schema.columns where table_name = 'assessment_submissions' and column_name like 'llm_%' order by 1`)).map(r => r.column_name);
ok(cols.join() === 'llm_completion_tokens,llm_cost_usd,llm_prompt_tokens', 'three cost columns added', cols);
ok(/check/i.test(await throws(`insert into assessment_submissions (llm_cost_usd) values (-1)`) || ''), 'negative cost refused');

await db.exec(`
  insert into assessment_submissions (submitted_at, report_source, llm_cost_usd, llm_prompt_tokens, llm_completion_tokens) values
    (now(), 'ai', 0.012345, 1800, 900),
    (now(), 'fallback', 0.004, 1800, 120),
    (now() - interval '62 days', 'ai', 0.02, 1800, 950),
    (now(), 'fallback', null, null, null);
`);

const asUser = async (uid, sql) => {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false)`);
  try { return await q(sql); } catch (e) { return e.message; }
  finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`); }
};

const s = (await asUser(ADMIN, `select admin_ai_cost_summary() s`))[0].s;
ok(Math.abs(Number(s.total_usd) - 0.036345) < 1e-9, 'total includes ai and rejected-reply (fallback) costs', s);
ok(s.reports_costed === 3, 'three reports have a cost', s);
ok(s.reports_uncosted === 1, 'one older report has no cost', s);
ok(Math.abs(Number(s.month_usd) - 0.016345) < 1e-9 && s.month_reports === 2, 'this month (Dhaka) counts only this month', s);
ok(Math.abs(Number(s.avg_usd) - 0.012115) < 1e-6, 'average per costed report', s);

ok(/admin only/.test(String(await asUser(USER, `select admin_ai_cost_summary()`))), 'signed-in non-admin refused');
await db.exec(`set role anon`);
ok(/permission denied/.test(await throws(`select admin_ai_cost_summary()`) || ''), 'anon cannot execute');
await db.exec(`reset role`);

await db.exec(rollback);
const after = await q(`select count(*)::int n from information_schema.columns where table_name = 'assessment_submissions' and column_name like 'llm_%'`);
ok(after[0].n === 0, 'rollback removes the columns');
ok((await q(`select count(*)::int n from pg_proc where proname = 'admin_ai_cost_summary'`))[0].n === 0, 'rollback removes the function');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
