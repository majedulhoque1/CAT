// Tests migration 0025 (failed report email -> admin alert; delivered_at; Life Audit 30 min) on PGlite,
// on top of 0024, with Supabase stand-ins (roles, Vault, pg_net, pg_cron).
// Run: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const m0024 = readFileSync(new URL('../migrations/0024_admin_push.sql', here), 'utf8');
const m0025 = readFileSync(new URL('../migrations/0025_report_email_alerts.sql', here), 'utf8');
const r0025 = readFileSync(new URL('../rollback/0025_report_email_alerts.down.sql', here), 'utf8');
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const q = async (sql, params) => (await db.query(sql, params)).rows;
const tryQ = async (sql, params) => { try { await q(sql, params); return 'ok'; } catch (e) { return 'ERR ' + e.message; } };

await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth; create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  grant usage on schema public to anon, authenticated, service_role;
  create table public.user_roles (user_id uuid, role text);
  create function public.has_role(u uuid, r text) returns boolean language sql stable as $$ select false $$;
  create table public.inquiries (id uuid primary key default gen_random_uuid(), type text not null default 'contact', name text, message text, status text default 'new', details jsonb default '{}', created_at timestamptz default now());
  create table public.site_bookings (id uuid primary key default gen_random_uuid(), full_name text, service_slug text, starts_at timestamptz, status text default 'pending_approval', created_at timestamptz default now());
  create table public.assessment_submissions (submission_id uuid primary key default gen_random_uuid(), full_name text, gmail text, submitted_at timestamptz not null default now(), source text, email_status text not null default 'pending', email_error text);
  create table public.site_services (slug text primary key, duration_minutes int not null);
  insert into public.site_services values ('life-audit', 60), ('career-clarity-session', 60);
  create schema vault; create table vault.decrypted_secrets (name text, decrypted_secret text);
  insert into vault.decrypted_secrets values ('notify_admin_url', 'https://x.supabase.co/functions/v1/notify-admin'), ('notify_admin_secret', 's3cret');
  create schema net; create table net.calls (url text, body jsonb, headers jsonb, timeout_milliseconds int);
  create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000)
    returns bigint language sql as $$ insert into net.calls values (url, body, headers, timeout_milliseconds); select 1::bigint $$;
  create schema cron; create table cron.job (jobname text primary key, schedule text, command text);
  create function cron.schedule(n text, s text, c text) returns bigint language sql as $$ insert into cron.job values (n, s, c) on conflict (jobname) do update set schedule = excluded.schedule; select 1::bigint $$;
  create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname = n; select true $$;
`);
await db.exec(m0024);
await db.exec(m0025);
ok(true, '0025 applies on top of 0024');
await db.exec(m0025);
ok(true, '0025 re-applies (idempotent)');

// Life Audit length
ok((await q(`select duration_minutes d from public.site_services where slug = 'life-audit'`))[0].d === 30, 'Life Audit is 30 minutes');
ok((await q(`select duration_minutes d from public.site_services where slug = 'career-clarity-session'`))[0].d === 60, 'Career Clarity Session untouched');
await q(`update public.site_services set duration_minutes = 45 where slug = 'life-audit'`);
await db.exec(m0025);
ok((await q(`select duration_minutes d from public.site_services where slug = 'life-audit'`))[0].d === 45, 're-applying never overwrites a later edit (45 stays)');
await q(`update public.site_services set duration_minutes = 30 where slug = 'life-audit'`);

// delivered_at
ok((await tryQ(`update public.assessment_submissions set delivered_at = now() where false`)) === 'ok', 'delivered_at column exists');

// alert kinds
await q(`insert into auth.users values ('11111111-1111-1111-1111-111111111111')`);
const [s1] = await q(`insert into public.admin_push_subscriptions (user_id, endpoint, p256dh, auth) values ('11111111-1111-1111-1111-111111111111', 'https://push.example/1', $1, $2) returning id`, ['B' + 'A'.repeat(86), 'a'.repeat(22)]);
ok((await tryQ(`insert into public.admin_push_log (subscription_id, kind, status) values ($1, 'email_failed', 'sent')`, [s1.id])) === 'ok', "log accepts kind 'email_failed'");
ok((await tryQ(`insert into public.admin_push_log (subscription_id, kind, status) values ($1, 'bogus', 'sent')`, [s1.id])).startsWith('ERR'), 'log still refuses unknown kinds');

// trigger
const calls = async () => (await q(`select body from net.calls where body->>'kind' = 'email_failed'`)).map(r => r.body.id);
await q(`delete from net.calls`);
const [site] = await q(`insert into public.assessment_submissions (full_name, gmail, source) values ('Rina', 'r@x.test', 'thriveabl_site') returning submission_id`);
const [app] = await q(`insert into public.assessment_submissions (full_name, gmail, source) values ('Old app', 'o@x.test', null) returning submission_id`);
await q(`update public.assessment_submissions set email_status = 'skipped' where submission_id = $1`, [site.submission_id]);
ok((await calls()).length === 0, "'skipped' (email off / sent recently) raises no alert");
await q(`update public.assessment_submissions set email_status = 'failed' where submission_id = $1`, [site.submission_id]);
ok((await calls()).join() === site.submission_id, 'site result turning failed calls notify-admin once with its id', await calls());
await q(`update public.assessment_submissions set email_status = 'failed', email_error = 'again' where submission_id = $1`, [site.submission_id]);
ok((await calls()).length === 1, 'staying failed does not alert again');
await q(`update public.assessment_submissions set email_error = 'x' where submission_id = $1`, [site.submission_id]);
ok((await calls()).length === 1, 'other column updates do not alert');
await q(`update public.assessment_submissions set email_status = 'failed' where submission_id = $1`, [app.submission_id]);
ok((await calls()).length === 1, 'CAT app (non-site) failures do not alert');
const sec = (await q(`select headers->>'x-notify-secret' s from net.calls limit 1`))[0].s;
ok(sec === 's3cret', 'call carries the Vault secret');
await q(`update public.assessment_submissions set email_status = 'sent' where submission_id = $1`, [site.submission_id]);
await q(`update public.assessment_submissions set email_status = 'failed' where submission_id = $1`, [site.submission_id]);
ok((await calls()).length === 2, 'a later new failure (after a resend worked) alerts again');

// a broken notify path never blocks the update
await q(`delete from vault.decrypted_secrets`);
ok((await tryQ(`update public.assessment_submissions set email_status = 'pending' where submission_id = $1`, [site.submission_id])) === 'ok'
  && (await tryQ(`update public.assessment_submissions set email_status = 'failed' where submission_id = $1`, [site.submission_id])) === 'ok', 'no Vault secrets: update still succeeds');
await db.exec(`drop function net.http_post(text, jsonb, jsonb, jsonb, int); create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language plpgsql as $$ begin raise exception 'pg_net down'; end $$;`);
await q(`insert into vault.decrypted_secrets values ('notify_admin_url', 'https://x'), ('notify_admin_secret', 's')`);
await q(`update public.assessment_submissions set email_status = 'pending' where submission_id = $1`, [site.submission_id]);
ok((await tryQ(`update public.assessment_submissions set email_status = 'failed' where submission_id = $1`, [site.submission_id])) === 'ok', 'pg_net error: update still succeeds');

// grants: callers cannot run the trigger function directly
ok((await q(`select has_function_privilege('anon', 'public.admin_push_after_email_failed()', 'execute') a, has_function_privilege('authenticated', 'public.admin_push_after_email_failed()', 'execute') b`)).every(r => !r.a && !r.b), 'anon/authenticated cannot execute the trigger function');

// rollback
await db.exec(r0025);
ok((await q(`select duration_minutes d from public.site_services where slug = 'life-audit'`))[0].d === 60, 'rollback: Life Audit back to 60');
ok((await q(`select count(*)::int n from public.admin_push_log where kind = 'email_failed'`))[0].n === 0, "rollback: 'email_failed' log rows removed");
ok((await tryQ(`insert into public.admin_push_log (subscription_id, kind, status) values ($1, 'email_failed', 'sent')`, [s1.id])).startsWith('ERR'), 'rollback: kind refused again');
ok((await tryQ(`update public.assessment_submissions set delivered_at = now() where false`)).startsWith('ERR'), 'rollback: delivered_at gone');
ok((await q(`select count(*)::int n from pg_trigger where tgname = 'admin_push_email_failed'`))[0].n === 0, 'rollback: trigger gone');
await db.exec(m0025);
ok((await q(`select duration_minutes d from public.site_services where slug = 'life-audit'`))[0].d === 30, 're-apply after rollback works');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
