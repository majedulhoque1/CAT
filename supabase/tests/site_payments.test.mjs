// Tests migration 0026 (manual bKash/Nagad/bank payment at booking) on PGlite, on top of 0021,
// with Supabase stand-ins (auth, roles, promo codes, pg_cron, and a recording admin_push_ping).
// Run: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const read = (p) => readFileSync(new URL(p, here), 'utf8');
const m21 = read('../migrations/0021_site_bookings.sql');
const m26 = read('../migrations/0026_site_payments.sql');
const rb26 = read('../rollback/0026_site_payments.down.sql');
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const q = async (sql, params) => (await db.query(sql, params)).rows;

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
  create schema cron; create table cron.job (jobname text primary key, schedule text, command text);
  create function cron.schedule(n text, s text, c text) returns bigint language sql as $$ insert into cron.job values (n, s, c) on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command; select 1::bigint $$;
  create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname = n; select true $$;
`);
await db.exec(m21);
// 0024 stand-in: the ping records instead of calling notify-admin; the insert trigger as 0024 has it.
await db.exec(`
  create table public.pings (kind text, id text, at timestamptz default clock_timestamp());
  create function public.admin_push_ping(p_kind text, p_id text) returns void language sql security definer set search_path = public as $$ insert into public.pings (kind, id) values (p_kind, p_id) $$;
  create function public.admin_push_after_insert() returns trigger language plpgsql security definer set search_path = public as $$
  begin perform public.admin_push_ping('booking', new.id::text); return null; end $$;
  create trigger admin_push_booking after insert on public.site_bookings for each row execute function public.admin_push_after_insert();
`);

await db.exec(m26);
ok(true, 'migration applies on 0021');
await db.exec(m26);
ok(true, 'migration re-applies (idempotent)');
ok((await q(`select schedule from cron.job where jobname = 'thriveabl-expire-payment-holds'`))[0]?.schedule === '*/5 * * * *', 'hold sweep scheduled every 5 minutes');
ok((await q(`select enabled, hold_minutes from site_payment_settings`)).map(r => `${r.enabled}|${r.hold_minutes}`).join() === 'false|30', 'payments start switched off, 30-minute hold');

// ---- helpers ----
const as = async (role, uid, sql, params) => {
  await db.exec(`set role ${role}; select set_config('request.jwt.claim.sub', '${uid || ''}', false)`);
  try { return await q(sql, params); } catch (e) { return 'ERR ' + e.message; }
  finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`); }
};
const today = (await q(`select (now() at time zone 'Asia/Dhaka')::date::text d`))[0].d;
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const slotsOf = async (svc) => (await as('anon', null, `select starts_at s from get_site_slots($1, $2::date, $3::date)`, [svc, today, addDays(today, 30)])).map(r => new Date(r.s).toISOString());
const intake = JSON.stringify({ situation: 'student', help_with: 'Choosing a subject' });
let n = 0;
const book = async (svc, startsAt, extra = {}) => {
  const a = Object.assign({ email: `pay${++n}@example.com`, code: null }, extra);
  const r = await as('anon', null, `select request_site_booking($1, $2::timestamptz, 'Test Person', $3, '+8801700000000', 'Asia/Dhaka', 'online', $4::jsonb, true, true, $5) r`,
    [svc, startsAt, a.email, intake, a.code]);
  return typeof r === 'string' ? r : r[0].r;
};
const pay = async (ref, token, method, trx, sender = '01711111111') => {
  const r = await as('anon', null, `select submit_site_payment($1, $2::uuid, $3, $4, $5) r`, [ref, token, method, trx, sender]);
  return typeof r === 'string' ? r : r[0].r;
};
const verify = async (uid, id, okFlag, note = null) => {
  const r = await as('authenticated', uid, `select admin_verify_site_payment($1::uuid, $2, $3) r`, [id, okFlag, note]);
  return typeof r === 'string' ? r : r[0].r;
};
const statusOf = async (ref) => (await q(`select status from site_bookings where booking_reference = $1`, [ref]))[0]?.status;
const pings = async () => (await q(`select count(*)::int c from pings`))[0].c;

// every 6th slot: far enough apart that a 60-minute session + buffer never overlaps the next
const career = (await slotsOf('career-clarity-session')).filter((_, i) => i % 6 === 0);
ok(career.length > 7, 'career session has slots', career.length);

// ---- switched off: nothing changes ----
await q(`update site_services set price_amount = 150000, requires_payment = true where slug = 'career-clarity-session'`);
let svcs = await as('anon', null, `select slug, price_amount, requires_payment from get_site_services()`);
ok(svcs.find(s => s.slug === 'career-clarity-session')?.requires_payment === false, 'payments off: services say no payment needed');
let r = await book('career-clarity-session', career[0]);
ok(r.status === 'ok' && r.booking_status === 'pending_approval' && !r.payment, 'payments off: paid service books as a request, as before', r);

// ---- switched on ----
await q(`update site_payment_settings set enabled = true, bkash_number = '01700000000', bank_details = 'BRAC Bank, A/C 123'`);
svcs = await as('anon', null, `select slug, price_amount, currency, requires_payment from get_site_services()`);
const cc = svcs.find(s => s.slug === 'career-clarity-session');
ok(cc.requires_payment === true && cc.price_amount === 150000 && cc.currency === 'BDT', 'anon sees the price and that payment is needed', cc);
ok(svcs.find(s => s.slug === 'life-audit')?.requires_payment === false, 'unpriced service: no payment');
ok(/permission denied/.test(await as('anon', null, `select * from site_payment_settings`)), 'anon cannot read payment settings');
ok(/permission denied/.test(await as('anon', null, `select * from site_payments`)), 'anon cannot read payments');
ok(/permission denied/.test(await as('anon', null, `select site_payment_info_internal()`)), 'anon cannot call site_payment_info_internal');

const p0 = await pings();
const A = await book('career-clarity-session', career[1]);
ok(A.status === 'ok' && A.booking_status === 'pending_payment', 'paid booking is held as pending_payment', A);
ok(A.payment && A.payment.amount === 150000 && A.payment.currency === 'BDT' && A.payment.bkash_number === '01700000000'
   && A.payment.bank_details && !('nagad_number' in A.payment) && /^[0-9a-f-]{36}$/.test(A.payment.token), 'reply carries amount, where to pay and a token', A.payment);
const holdMin = (new Date(A.payment.hold_until) - Date.now()) / 60000;
ok(holdMin > 29 && holdMin <= 30.1, 'hold lasts 30 minutes', holdMin);
ok(!(await slotsOf('career-clarity-session')).includes(career[1]), 'a held slot is not offered');
ok((await pings()) === p0, 'a hold does not ping Samir');

// ---- submitting the transaction ID ----
ok((await pay(A.booking_reference, '00000000-0000-0000-0000-000000000000', 'bkash', 'ABC123XYZ9')).status === 'not_found', 'wrong token: not_found');
ok((await pay(A.booking_reference, A.payment.token, 'nagad', 'ABC123XYZ9')).field === 'method', 'Nagad has no number: method refused');
ok((await pay(A.booking_reference, A.payment.token, 'bkash', 'ab')).field === 'trx_id', 'too-short transaction ID refused');
ok((await pay(A.booking_reference, A.payment.token, 'bkash', 'ABC;DROP')).field === 'trx_id', 'odd characters refused');
r = await pay(A.booking_reference.toLowerCase(), A.payment.token, 'bkash', ' abc123 xyz9 ');
ok(r.status === 'ok' && r.booking_status === 'payment_review' && r.confirm_hours === 12, 'payment accepted (ref and ID normalised)', r);
ok((await statusOf(A.booking_reference)) === 'payment_review', 'booking now payment_review');
ok((await q(`select hold_until from site_bookings where booking_reference = $1`, [A.booking_reference]))[0].hold_until === null, 'hold cleared once paid');
const payA = (await q(`select * from site_payments where booking_reference = $1`, [A.booking_reference]))[0];
ok(payA && payA.trx_id === 'ABC123XYZ9' && payA.amount === 150000 && payA.status === 'submitted' && payA.method === 'bkash', 'payment row recorded', payA);
ok((await pings()) === p0 + 1, 'payment to check pings Samir once');
ok((await pay(A.booking_reference, A.payment.token, 'bkash', 'ABC123XYZ9')).status === 'ok', 'double tap: same ID is fine');
ok((await pay(A.booking_reference, A.payment.token, 'bkash', 'OTHER12345')).status === 'already_submitted', 'a second, different ID is refused');
ok((await slotsOf('career-clarity-session')).includes(career[1]) === false, 'payment_review keeps the slot');

const B = await book('career-clarity-session', career[2]);
ok((await pay(B.booking_reference, B.payment.token, 'bkash', 'abc123xyz9')).status === 'trx_used', 'the same bKash ID cannot pay twice');
const st = await as('anon', null, `select get_site_payment_state($1, $2::uuid) r`, [B.booking_reference, B.payment.token]);
ok(st[0].r.status === 'pending_payment' && st[0].r.live === true, 'resume: hold is live', st[0].r);
ok((await as('anon', null, `select get_site_payment_state($1, $2::uuid) r`, [B.booking_reference, A.payment.token]))[0].r.status === 'not_found', 'resume: wrong token reveals nothing');

// ---- verify ----
ok(/permission denied/.test(await as('anon', null, `select admin_verify_site_payment($1::uuid, true, null)`, [payA.id])), 'anon cannot verify');
ok((await verify(USER, payA.id, true)).status === 'forbidden', 'non-admin cannot verify');
r = await verify(ADMIN, payA.id, true, 'Seen in bKash app');
ok(r.status === 'ok' && r.payment_status === 'verified' && r.booking_status === 'confirmed', 'admin verify: payment verified, booking confirmed', r);
const vp = (await q(`select status, verified_by, verified_at, admin_note from site_payments where id = $1`, [payA.id]))[0];
ok(vp.status === 'verified' && vp.verified_by === ADMIN && vp.verified_at && vp.admin_note === 'Seen in bKash app', 'verification recorded who and when', vp);
ok((await verify(ADMIN, payA.id, true)).status === 'already_done', 'second verify: already_done');
const evA = (await q(`select action from site_booking_events e join site_bookings b on b.id = e.booking_id where b.booking_reference = $1 order by e.id`, [A.booking_reference])).map(x => x.action);
ok(evA.join() === 'created:pending_payment,status:pending_payment->payment_review,status:payment_review->confirmed', 'event trail', evA);

// ---- reject ----
r = await pay(B.booking_reference, B.payment.token, 'bank_transfer', 'FT2612150001');
ok(r.status === 'ok', 'bank transfer accepted', r);
const payB = (await q(`select id from site_payments where booking_reference = $1`, [B.booking_reference]))[0];
r = await verify(ADMIN, payB.id, false, 'Not in the bank statement');
ok(r.status === 'ok' && r.payment_status === 'rejected' && r.booking_status === 'cancelled_by_admin', 'not found: payment rejected, booking cancelled', r);
ok((await q(`select cancellation_reason from site_bookings where booking_reference = $1`, [B.booking_reference]))[0].cancellation_reason === 'Not in the bank statement', 'reason kept');
ok((await slotsOf('career-clarity-session')).includes(career[2]), 'rejected booking frees the slot');

// ---- holds expire ----
const C = await book('career-clarity-session', career[3]);
await q(`update site_bookings set hold_until = now() - interval '1 minute' where booking_reference = $1`, [C.booking_reference]);
ok((await slotsOf('career-clarity-session')).includes(career[3]), 'an expired hold is offered again');
const D = await book('career-clarity-session', career[3]);
ok(D.status === 'ok' && D.booking_status === 'pending_payment', 'someone else can take an expired hold', D);
ok((await statusOf(C.booking_reference)) === 'payment_expired', 'the old hold is marked payment_expired');
const p1 = await pings();
r = await pay(C.booking_reference, C.payment.token, 'bkash', 'LATE000001');
ok(r.status === 'expired_slot_lost', 'late payment for a lost slot: expired_slot_lost', r);
ok((await q(`select status from site_payments where booking_reference = $1`, [C.booking_reference]))[0]?.status === 'submitted', 'the money is still recorded for Samir');
ok((await pings()) === p1 + 1, 'and Samir is pinged');
ok((await statusOf(C.booking_reference)) === 'payment_expired', 'the lost booking stays expired');
ok((await pay(C.booking_reference, C.payment.token, 'bkash', 'LATE000002')).status === 'already_submitted', 'no second payment on a lost slot');
r = await verify(ADMIN, (await q(`select id from site_payments where booking_reference = $1`, [C.booking_reference]))[0].id, true);
ok(r.status === 'ok' && r.booking_status === 'payment_expired', 'verifying money for a lost slot does not confirm it', r);

const E = await book('career-clarity-session', career[4]);
await q(`update site_bookings set hold_until = now() - interval '1 minute' where booking_reference = $1`, [E.booking_reference]);
ok((await q(`select expire_site_payment_holds() n`))[0].n >= 1, 'sweep expires old holds');
ok((await statusOf(E.booking_reference)) === 'payment_expired', 'swept hold is payment_expired');
r = await pay(E.booking_reference, E.payment.token, 'bkash', 'LATE000003');
ok(r.status === 'ok' && (await statusOf(E.booking_reference)) === 'payment_review', 'late payment while the slot is still free revives the booking', r);

// ---- client lets go of a hold ----
const G = await book('career-clarity-session', career[6]);
ok((await as('anon', null, `select cancel_site_payment_hold($1, $2::uuid) r`, [G.booking_reference, A.payment.token]))[0].r.status === 'not_found', 'cancel with the wrong token does nothing');
ok((await as('anon', null, `select cancel_site_payment_hold($1, $2::uuid) r`, [G.booking_reference, G.payment.token]))[0].r.status === 'ok', 'client cancels their own hold');
ok((await statusOf(G.booking_reference)) === 'cancelled_by_client' && (await slotsOf('career-clarity-session')).includes(career[6]), 'the time is free again at once');
ok((await as('anon', null, `select cancel_site_payment_hold($1, $2::uuid) r`, [A.booking_reference, A.payment.token]))[0].r.status === 'not_found', 'a paid booking cannot be cancelled this way');

// ---- guard ----
ok(/cannot move/.test(await as('authenticated', ADMIN, `update site_bookings set status = 'confirmed' where booking_reference = $1`, [C.booking_reference])), 'payment_expired cannot jump to confirmed');
const F = await book('career-clarity-session', career[5]);
ok(Array.isArray(await as('authenticated', ADMIN, `update site_bookings set status = 'confirmed' where booking_reference = $1`, [F.booking_reference])) && (await statusOf(F.booking_reference)) === 'confirmed', 'admin may confirm a held booking by hand (paid in person)');

// ---- free code never pays ----
await q(`update site_services set price_amount = 200000, requires_payment = true where slug = 'life-audit'`);
await q(`insert into promo_codes (code, service_slug, issued_to, expires_at) values ('LIFE-FREE1', 'life-audit', 'free@example.com', now() + interval '1 day')`);
const life = await slotsOf('life-audit');
r = await book('life-audit', life[life.length - 1], { email: 'free@example.com', code: 'LIFE-FREE1' });
ok(r.status === 'ok' && r.booking_status === 'pending_approval' && r.free === true && !r.payment, 'free code: no payment step', r);
const life2 = await slotsOf('life-audit');
r = await book('life-audit', life2[0], { email: 'paid-life@example.com' });
ok(r.status === 'ok' && r.booking_status === 'pending_payment' && r.payment?.amount === 200000, 'same service without a code: pay', r);

// ---- admin edits ----
ok(Array.isArray(await as('authenticated', ADMIN, `update site_payment_settings set nagad_number = '01800000000', hold_minutes = 45`)), 'admin edits payment settings');
ok((await q(`select nagad_number, hold_minutes from site_payment_settings`))[0].hold_minutes === 45, 'settings saved');
ok(/check constraint|violates/.test(await as('authenticated', ADMIN, `update site_payment_settings set hold_minutes = 5`)), 'hold under 10 minutes refused');
ok((await as('authenticated', USER, `update site_payment_settings set enabled = false returning 1`)).length === 0, 'non-admin cannot change settings');
ok(Array.isArray(await as('authenticated', ADMIN, `update site_services set price_amount = 120000 where slug = 'career-clarity-session'`)), 'admin edits a price');
ok(/permission denied/.test(await as('authenticated', ADMIN, `update site_services set slug = 'x' where slug = 'career-clarity-session'`)), 'slug still not editable');
ok((await as('authenticated', ADMIN, `select count(*)::int c from site_payments`))[0].c >= 4, 'admin reads payments');

// ---- rollback, then forward again ----
await db.exec(rb26);
ok(true, 'rollback applies');
ok((await q(`select count(*)::int c from information_schema.columns where table_name = 'site_bookings' and column_name in ('hold_until','payment_token','price_amount','currency')`))[0].c === 0, 'rollback drops the booking columns');
ok((await q(`select count(*)::int c from site_bookings where status in ('pending_payment','payment_review','payment_expired')`))[0].c === 0, 'rollback closes paid states');
ok(!(await q(`select 1 from cron.job where jobname = 'thriveabl-expire-payment-holds'`)).length, 'rollback unschedules the sweep');
const g = await slotsOf('career-clarity-session');
r = await book('career-clarity-session', g[0]);
ok(r.status === 'ok' && r.booking_status === 'pending_approval', '0021 booking works after rollback', r);
await db.exec(m26);
ok(true, 'migration re-applies after rollback');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
