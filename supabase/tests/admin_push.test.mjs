// Tests migration 0024 (admin phone notifications) on PGlite with Supabase stand-ins
// (auth, roles, the three source tables, Vault, pg_net, pg_cron).
// Run: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const migration = readFileSync(new URL('../migrations/0024_admin_push.sql', here), 'utf8');
const rollback = readFileSync(new URL('../rollback/0024_admin_push.down.sql', here), 'utf8');
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const q = async (sql, params) => (await db.query(sql, params)).rows;

const ADMIN = '11111111-1111-1111-1111-111111111111';
const ADMIN2 = '33333333-3333-3333-3333-333333333333';
const USER = '22222222-2222-2222-2222-222222222222';
const P256 = 'B' + 'A'.repeat(86);   // 87 chars, like a real p256dh
const AUTH = 'a'.repeat(22);         // 22 chars, like a real auth secret

await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key);
  insert into auth.users values ('${ADMIN}'), ('${ADMIN2}'), ('${USER}');
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  create table public.user_roles (user_id uuid, role text);
  insert into public.user_roles values ('${ADMIN}', 'admin'), ('${ADMIN2}', 'admin');
  create function public.has_role(u uuid, r text) returns boolean language sql stable security definer set search_path = public as $$ select exists (select 1 from public.user_roles where user_id = u and role = r) $$;
  create table public.inquiries (id uuid primary key default gen_random_uuid(), type text not null default 'contact', name text not null, email text, message text, status text not null default 'new', details jsonb not null default '{}', created_at timestamptz not null default now());
  create table public.site_bookings (id uuid primary key default gen_random_uuid(), full_name text, service_slug text, starts_at timestamptz, status text not null default 'pending_approval', created_at timestamptz not null default now());
  create table public.assessment_submissions (submission_id uuid primary key default gen_random_uuid(), full_name text, submitted_at timestamptz not null default now(), source text);
  -- Vault, pg_net and pg_cron stand-ins
  create schema vault; create table vault.decrypted_secrets (name text, decrypted_secret text);
  create schema net; create table net.calls (url text, body jsonb, headers jsonb, timeout_milliseconds int);
  create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000)
    returns bigint language sql as $$ insert into net.calls values (url, body, headers, timeout_milliseconds); select 1::bigint $$;
  create schema cron; create table cron.job (jobname text primary key, schedule text, command text);
  create function cron.schedule(n text, s text, c text) returns bigint language sql as $$ insert into cron.job values (n, s, c) on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command; select 1::bigint $$;
  create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname = n; select true $$;
`);

await db.exec(migration);
ok(true, 'migration applies');
await db.exec(migration);
ok(true, 'migration re-applies (idempotent)');
ok((await q(`select schedule, command from cron.job where jobname = 'thriveabl-admin-push-sweep'`)).map(r => r.schedule + '|' + r.command).join() === `*/15 * * * *|select public.admin_push_ping('sweep', null)`, 'sweep scheduled every 15 minutes, once');

const as = async (role, uid, sql, params) => {
  await db.exec(`set role ${role}; select set_config('request.jwt.claim.sub', '${uid || ''}', false)`);
  try { return await q(sql, params); } catch (e) { return 'ERR ' + e.message; }
  finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`); }
};
const save = async (uid, o = {}) => {
  const a = Object.assign({ endpoint: 'https://web.push.apple.com/phone-1', p256dh: P256, auth: AUTH, prefs: null, qs: 22, qe: 8, device: 'iPhone' }, o);
  const r = await as('authenticated', uid, 'select public.admin_push_save($1,$2,$3,$4,$5,$6,$7) r', [a.endpoint, a.p256dh, a.auth, a.prefs, a.qs, a.qe, a.device]);
  return typeof r === 'string' ? r : r[0].r;
};
const calls = async () => q('select * from net.calls');

// --- triggers do nothing until Vault has the URL and secret ---
await db.exec(`insert into public.inquiries (name, message) values ('Rina', 'Hello there, a question')`);
ok((await calls()).length === 0, 'no secrets in Vault → no call, insert still works');
await db.exec(`insert into vault.decrypted_secrets values ('notify_admin_url', 'https://x.supabase.co/functions/v1/notify-admin'), ('notify_admin_secret', 's3cret')`);

await db.exec(`delete from net.calls; insert into public.inquiries (name, message) values ('Rina', 'Hello there, a question')`);
let c = await calls();
ok(c.length === 1 && c[0].body.kind === 'inquiry' && /^[0-9a-f-]{36}$/.test(c[0].body.id) && c[0].headers['x-notify-secret'] === 's3cret' && c[0].url.endsWith('/notify-admin'), 'Contact message → one call with kind + id + secret', c);
ok(!JSON.stringify(c[0].body).includes('Rina') && !JSON.stringify(c[0].body).includes('Hello'), 'the call carries no name or message text');
await db.exec(`delete from net.calls; insert into public.inquiries (type, name, message) values ('consultation', 'X', 'old type')`);
ok((await calls()).length === 0, 'non-contact inquiry types do not alert');
await db.exec(`delete from net.calls; insert into public.site_bookings (full_name, service_slug, starts_at) values ('Rina', 'life-audit', now() + interval '3 days')`);
c = await calls();
ok(c.length === 1 && c[0].body.kind === 'booking', 'booking request → booking call', c);
await db.exec(`delete from net.calls; insert into public.assessment_submissions (full_name, source) values ('Tanvir', 'thriveabl_site')`);
c = await calls();
ok(c.length === 1 && c[0].body.kind === 'assessment', 'finished test → assessment call', c);
await db.exec(`delete from net.calls; insert into public.inquiries (name, message) select 'n' || g, 'message text here' from generate_series(1, 5) g`);
ok((await calls()).length === 5, 'one call per row on a multi-row insert');

// a broken pg_net must never block the insert
await db.exec(`create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language plpgsql as $$ begin raise exception 'net is down'; end $$`);
const before = (await q('select count(*)::int n from public.inquiries'))[0].n;
const r1 = await q(`insert into public.inquiries (name, message) values ('Still', 'saved even when net fails') returning id`).catch(e => 'ERR ' + e.message);
ok(Array.isArray(r1) && (await q('select count(*)::int n from public.inquiries'))[0].n === before + 1, 'pg_net failure: the message is still saved', r1);
await db.exec(`create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language sql as $$ insert into net.calls values (url, body, headers, timeout_milliseconds); select 1::bigint $$`);

// --- save / remove a phone ---
let r = await save(ADMIN);
ok(r.status === 'ok' && r.id, 'admin saves a phone', r);
let sub = (await q('select * from public.admin_push_subscriptions'))[0];
ok(sub.user_id === ADMIN && sub.prefs.tests === false && sub.prefs.messages === true && sub.quiet_start === 22 && sub.quiet_end === 8, 'defaults stored', sub);
r = await save(ADMIN, { prefs: { tests: true, messages: false, junk: true, wins: 'yes' }, qs: 23, qe: 7 });
sub = (await q('select * from public.admin_push_subscriptions'))[0];
ok((await q('select count(*)::int n from public.admin_push_subscriptions'))[0].n === 1 && sub.prefs.tests === true && sub.prefs.messages === false && sub.prefs.wins === true && !('junk' in sub.prefs) && sub.quiet_start === 23, 'same phone updates in place; prefs sanitised', sub);
ok((await save(USER)).status === 'forbidden', 'non-admin cannot save');
ok((await save(null)).status === 'forbidden' || String(await as('anon', null, `select public.admin_push_save('https://a.b/c','${P256}','${AUTH}')`)).startsWith('ERR'), 'anon cannot save');
ok((await save(ADMIN, { endpoint: 'http://insecure.example/x' })).status === 'invalid', 'http endpoint refused');
ok((await save(ADMIN, { p256dh: 'short' })).status === 'invalid', 'bad key refused');
ok((await save(ADMIN, { qs: 24 })).field === 'quiet', 'quiet hour out of range refused');
r = await save(ADMIN2);
ok((await q('select user_id from public.admin_push_subscriptions'))[0].user_id === ADMIN2, 'same phone signed in by another admin moves to them');
await save(ADMIN, { endpoint: 'https://fcm.googleapis.com/fcm/send/phone-2' });

ok((await as('authenticated', ADMIN, 'select endpoint from public.admin_push_subscriptions')).length === 1, 'admin reads only their own phones');
ok((await as('authenticated', USER, 'select * from public.admin_push_subscriptions')).length === 0, 'non-admin reads nothing');
ok(String(await as('anon', null, 'select * from public.admin_push_subscriptions')).startsWith('ERR'), 'anon read refused');
ok(String(await as('authenticated', ADMIN, `insert into public.admin_push_subscriptions (user_id, endpoint, p256dh, auth) values ('${ADMIN}', 'https://x/y', '${P256}', '${AUTH}')`)).startsWith('ERR'), 'direct insert refused (writes go through the function)');
ok(String(await as('authenticated', ADMIN, `update public.admin_push_subscriptions set prefs = '{}'`)).startsWith('ERR'), 'direct update refused');
r = await as('authenticated', ADMIN, `select public.admin_push_remove('https://web.push.apple.com/phone-1') r`);
ok(r[0].r.removed === 0, "cannot remove another admin's phone");
r = await as('authenticated', ADMIN, `select public.admin_push_remove('https://fcm.googleapis.com/fcm/send/phone-2') r`);
ok(r[0].r.removed === 1, 'removes own phone');

// --- log and stats are service-role only ---
ok(String(await as('authenticated', ADMIN, 'select * from public.admin_push_log')).startsWith('ERR'), 'admin app cannot read the log');
ok(String(await as('authenticated', ADMIN, 'select public.admin_push_stats()')).startsWith('ERR'), 'admin app cannot call stats');
ok(String(await as('anon', null, `select public.admin_push_ping('sweep', null)`)).startsWith('ERR'), 'anon cannot trigger notify-admin');
ok(String(await as('authenticated', ADMIN, `select public.admin_push_ping('sweep', null)`)).startsWith('ERR'), 'signed-in users cannot trigger notify-admin');
const sid = (await q('select id from public.admin_push_subscriptions'))[0].id;
{ const w = await as('service_role', null, `insert into public.admin_push_log (subscription_id, kind, ref_id, status) values ('${sid}', 'inquiry', 'x', 'held') returning id`); ok(Array.isArray(w) && w.length === 1, 'service role writes the log', w); }
ok(String(await as('service_role', null, `insert into public.admin_push_log (subscription_id, kind, status) values ('${sid}', 'spam', 'sent')`)).startsWith('ERR'), 'log kind is checked');

// stats
await db.exec(`delete from public.inquiries; delete from public.site_bookings; delete from public.assessment_submissions`);
await db.exec(`
  insert into public.inquiries (name, message, status) values ('a', 'message one', 'new'), ('b', 'message two', 'contacted');
  insert into public.inquiries (type, name, message) values ('consultation', 'c', 'not counted');
  insert into public.site_bookings (full_name, status) values ('x', 'pending_approval'), ('y', 'confirmed'), ('z', 'reschedule_requested');
  insert into public.assessment_submissions (full_name) select 't' from generate_series(1, 4);
  insert into public.assessment_submissions (full_name, submitted_at) select 'old', now() - interval '70 days' from generate_series(1, 3);
`);
const st = (await as('service_role', null, 'select public.admin_push_stats() s'))[0].s;
ok(st.open_now === 3, 'badge = 1 new message + 2 bookings waiting', st);
ok(st.tests_week === 4 && st.tests_month === 4 && st.best_prev_month === 3, 'test counts this week/month and best earlier month', st);
ok(st.booked_week === 1 && st.arrived_today === 5, 'booked this week, arrived today (contact only)', st);
ok(/^\d{4}-\d{2}-\d{2}$/.test(st.today) && /^\d{4}-\d{2}$/.test(st.month), 'date keys', st);

// --- rollback ---
await db.exec(rollback);
ok((await q(`select count(*)::int n from cron.job where jobname = 'thriveabl-admin-push-sweep'`))[0].n === 0, 'rollback unschedules the sweep');
await db.exec(`delete from net.calls; insert into public.inquiries (name, message) values ('after', 'rollback message')`);
ok((await calls()).length === 0, 'rollback: no more calls');
ok((await q(`select count(*)::int n from pg_tables where tablename like 'admin_push%'`))[0].n === 0, 'rollback drops both tables');
await db.exec(migration);
ok(true, 'migration re-applies after rollback');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
