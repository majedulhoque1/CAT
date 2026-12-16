// Tests migration 0027 (free codes never expire; cancelling before the session gives the code back)
// on PGlite, on top of 0021, with the same Supabase stand-ins as site_bookings.test.mjs.
// Run: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const read = (p) => readFileSync(new URL(p, here), 'utf8');
const m21 = read('../migrations/0021_site_bookings.sql');
const m27 = read('../migrations/0027_free_codes_no_expiry.sql');
const rb27 = read('../rollback/0027_free_codes_no_expiry.down.sql');
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const q = async (sql, params) => (await db.query(sql, params)).rows;
const throws = async (sql, params) => { try { await db.query(sql, params); return null; } catch (e) { return e.message; } };
const ADMIN = '11111111-1111-1111-1111-111111111111';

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
  create function public.set_updated_at() returns trigger language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
  create table public.site_settings (key text primary key, value text);
  insert into public.site_settings values ('timezone', 'Asia/Dhaka');
  create function public.kit_timezone() returns text language sql stable security definer set search_path = public as $$ select coalesce((select value from public.site_settings where key = 'timezone'), 'UTC') $$;
  create table public.bookings (id uuid primary key default gen_random_uuid(), date date not null, time time not null, status text not null default 'pending');
  create table public.promo_codes (
    id uuid primary key default gen_random_uuid(), code text not null unique,
    service_slug text not null check (service_slug = 'life-audit'),
    issued_to text not null, status text not null default 'unused' check (status in ('unused','redeemed')),
    booking_ref text, sent_at timestamptz, created_at timestamptz not null default now(), expires_at timestamptz not null);
`);
await db.exec(m21);

// Codes as they are on the live database before 0027: all with a 7-day end date.
await db.exec(`insert into promo_codes (code, service_slug, issued_to, status, booking_ref, expires_at) values
  ('CAT-AAAAAA', 'life-audit', 'a@example.com', 'unused',   null,        now() + interval '7 days'),
  ('CAT-BBBBBB', 'life-audit', 'b@example.com', 'unused',   null,        now() - interval '1 day'),
  ('CAT-USEDUP', 'life-audit', 'u@example.com', 'redeemed', 'TB-OLD001', now() + interval '3 days')`);

// ---- 1. migration ----
await db.exec(m27);
ok(true, 'migration applies');
await db.exec(m27);
ok(true, 'migration re-applies (idempotent)');
const codes = Object.fromEntries((await q(`select code, expires_at from promo_codes`)).map(r => [r.code, r.expires_at]));
ok(codes['CAT-AAAAAA'] === null, 'unused code loses its end date');
ok(codes['CAT-BBBBBB'] === null, 'unused code whose 7 days ran out works again');
ok(codes['CAT-USEDUP'] !== null, 'a used code keeps its date (history)');
ok((await q(`select is_nullable from information_schema.columns where table_name = 'promo_codes' and column_name = 'expires_at'`))[0].is_nullable === 'YES', 'expires_at is optional');
await db.exec(`insert into promo_codes (code, service_slug, issued_to) values ('CAT-NEWONE', 'life-audit', 'n@example.com')`);
ok((await q(`select expires_at from promo_codes where code = 'CAT-NEWONE'`))[0].expires_at === null, 'a new code can be issued without an end date');

// ---- helpers ----
const today = (await q(`select (now() at time zone 'Asia/Dhaka')::date::text d`))[0].d;
const plusDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const all = await q(`select starts_at::text s, extract(epoch from starts_at)::bigint ep from get_site_slots('life-audit', $1::date, $2::date)`, [today, plusDays(today, 30)]);
// Times at least 90 min apart (60 min + 15 min buffer on the 30-min grid), so test bookings never overlap.
const spaced = [];
for (const x of all) if (!spaced.length || Number(x.ep) - Number(spaced[spaced.length - 1].ep) >= 5400) spaced.push(x);
ok(spaced.length >= 6, 'enough separate times to book', spaced.length);
const intake = JSON.stringify({ situation: 'student', help_with: 'Choosing a subject' });
const book = async (startsAt, email, code) => {
  await db.exec(`set role anon`);
  try {
    return (await q(`select request_site_booking('life-audit', $1::timestamptz, 'Test Person', $2, null, 'Asia/Dhaka', 'online', $3::jsonb, true, true, $4) r`, [startsAt, email, intake, code]))[0].r;
  } finally { await db.exec(`reset role`); }
};
const asAdmin = async fn => { await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${ADMIN}', false)`); try { return await fn(); } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`); } };
const setStatus = (ref, status) => asAdmin(() => q(`update site_bookings set status = $2 where booking_reference = $1`, [ref, status]));
const code = c => q(`select status, booking_ref from promo_codes where code = $1`, [c]).then(r => r[0]);
const events = ref => q(`select action, actor::text from site_booking_events where booking_reference = $1 order by id`, [ref]);

// ---- 2. a code with no end date books ----
let r = await book(spaced[0].s, 'b@example.com', 'CAT-BBBBBB');
ok(r.status === 'ok' && r.free === true, 'code whose 7 days had run out books a free Life Audit', r);
const refB = r.booking_reference;
ok((await code('CAT-BBBBBB')).status === 'redeemed', 'booking spends the code');

// ---- 3. client cancels before the session: the code comes back ----
await setStatus(refB, 'cancelled_by_client');
let c = await code('CAT-BBBBBB');
ok(c.status === 'unused' && c.booking_ref === null, 'client cancels before the session: code works again', c);
const evB = await events(refB);
ok(evB.some(e => e.action === 'code_returned' && e.actor === ADMIN), 'code handed back is logged with who cancelled', evB);
r = await book(spaced[1].s, 'b@example.com', 'CAT-BBBBBB');
ok(r.status === 'ok' && r.free === true, 'the same code books again', r);
const refB2 = r.booking_reference;
ok((await code('CAT-BBBBBB')).booking_ref === refB2, 'code now points at the new booking');

// ---- 4. Samir cancels before the session: the code comes back too ----
await setStatus(refB2, 'cancelled_by_admin');
ok((await code('CAT-BBBBBB')).status === 'unused', 'Samir cancels before the session: code works again');

// ---- 5. a missed session spends the code ----
r = await book(spaced[2].s, 'a@example.com', 'CAT-AAAAAA');
ok(r.status === 'ok', 'second person books with a code', r);
const refA = r.booking_reference;
await setStatus(refA, 'confirmed');
await setStatus(refA, 'no_show');
ok((await code('CAT-AAAAAA')).status === 'redeemed', 'no-show: the code stays spent');
ok(!(await events(refA)).some(e => e.action === 'code_returned'), 'no-show logs no code hand-back');

// ---- 6. a completed session spends the code ----
r = await book(spaced[3].s, 'n@example.com', 'CAT-NEWONE');
const refN = r.booking_reference;
await setStatus(refN, 'confirmed');
await setStatus(refN, 'completed');
ok((await code('CAT-NEWONE')).status === 'redeemed', 'completed session: the code stays spent');

// ---- 7. cancelled after the start: the code stays spent ----
await db.exec(`insert into promo_codes (code, service_slug, issued_to, status, booking_ref) values ('CAT-LATE01', 'life-audit', 'late@example.com', 'redeemed', 'TB-LATE01')`);
await db.exec(`insert into site_bookings (booking_reference, service_slug, starts_at, ends_at, blocked, status, full_name, email, promo_code)
  values ('TB-LATE01', 'life-audit', now() - interval '2 hours', now() - interval '1 hour', tstzrange(now() - interval '2 hours', now() - interval '45 minutes'), 'confirmed', 'Late', 'late@example.com', 'CAT-LATE01')`);
await setStatus('TB-LATE01', 'cancelled_by_client');
ok((await code('CAT-LATE01')).status === 'redeemed', 'cancelled after the start: the code stays spent');

// ---- 8. an old booking cannot take back a code that moved on ----
await db.exec(`insert into promo_codes (code, service_slug, issued_to, status, booking_ref) values ('CAT-MOVED1', 'life-audit', 'm@example.com', 'redeemed', 'TB-NEWER1')`);
await db.query(`insert into site_bookings (booking_reference, service_slug, starts_at, ends_at, blocked, status, full_name, email, promo_code)
  values ('TB-OLDER1', 'life-audit', $1::timestamptz, $1::timestamptz + interval '60 minutes', tstzrange($1::timestamptz, $1::timestamptz + interval '75 minutes'), 'pending_approval', 'Moved', 'm@example.com', 'CAT-MOVED1')`, [spaced[4].s]);
await setStatus('TB-OLDER1', 'cancelled_by_client');
c = await code('CAT-MOVED1');
ok(c.status === 'redeemed' && c.booking_ref === 'TB-NEWER1', 'cancelling an older booking leaves a code that now belongs to another booking', c);

// ---- 9. a paid (no-code) booking cancels as before ----
r = await book(spaced[5].s, 'plain@example.com', null);
ok(r.status === 'ok' && r.free === false, 'booking without a code', r);
await setStatus(r.booking_reference, 'cancelled_by_client');
ok(!(await events(r.booking_reference)).some(e => e.action === 'code_returned'), 'no code, nothing handed back');

// ---- 10. privileges ----
await db.exec(`set role anon`);
ok(/permission denied/.test(await throws(`select public.site_booking_return_code()`) || ''), 'anon cannot call the trigger function');
await db.exec(`reset role`);

// ---- 11. rollback ----
const undated = (await q(`select code from promo_codes where expires_at is null`)).map(r => r.code);
ok(undated.length >= 1, 'some codes have no end date before the rollback', undated);
await db.exec(rb27);
ok((await q(`select count(*)::int n from pg_trigger where tgname = 'site_booking_return_code'`))[0].n === 0, 'rollback removes the trigger');
ok((await q(`select is_nullable from information_schema.columns where table_name = 'promo_codes' and column_name = 'expires_at'`))[0].is_nullable === 'NO', 'rollback makes expires_at required again');
ok((await q(`select count(*)::int n from promo_codes where expires_at is null`))[0].n === 0, 'rollback gives every code an end date');
ok((await q(`select count(*)::int n from promo_codes where code = any($1::text[]) and expires_at > now() + interval '6 days'`, [undated]))[0].n === undated.length, 'codes without a date get 7 days, not an instant expiry');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
