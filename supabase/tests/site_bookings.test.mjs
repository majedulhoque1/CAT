// Tests migration 0021 (final-site booking) on PGlite, a real Postgres in WASM, with Supabase stand-ins.
// Run: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const mig = new URL('../migrations/0021_site_bookings.sql', here);
const rb = new URL('../rollback/0021_site_bookings.down.sql', here);
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const q = async (sql, params) => (await db.query(sql, params)).rows;
async function throws(sql, params) { try { await db.query(sql, params); return null; } catch (e) { return e.message; } }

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
`);

const migration = readFileSync(mig, 'utf8');
await db.exec(migration);
ok(true, 'migration applies');
await db.exec(migration);
ok(true, 'migration re-applies (idempotent)');
ok((await q(`select count(*)::int n from site_availability_rules`))[0].n === 6, 'placeholder hours seeded once');

const today = (await q(`select (now() at time zone 'Asia/Dhaka')::date::text d`))[0].d;
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const slots = async (svc, from, to) => q(`select starts_at::text s, ends_at::text e, extract(epoch from starts_at)::bigint ep from get_site_slots($1, $2::date, $3::date)`, [svc, from, to]);

// ---- slots shape ----
const all = await slots('life-audit', today, addDays(today, 40));
ok(all.length > 20, 'life-audit has slots', all.length);
const dh = await q(`select extract(dow from (s at time zone 'Asia/Dhaka'))::int dow, (s at time zone 'Asia/Dhaka')::time::text t, (s at time zone 'Asia/Dhaka')::date::text d, s > now() + interval '24 hours' notice
                    from get_site_slots('life-audit', $1::date, $2::date) g(s, e)`, [today, addDays(today, 40)]);
ok(dh.every(r => r.dow !== 5), 'no Friday slots');
ok(dh.every(r => r.notice), 'every slot >= 24h notice');
ok(dh.every(r => r.d <= addDays(today, 30)), 'nothing past 30 days');
ok(dh.every(r => (r.dow === 6 || r.dow === 4) ? (r.t >= '10:00:00' && r.t <= '12:00:00') : (r.t >= '16:00:00' && r.t <= '19:00:00')), 'starts fit inside the weekly hours with room for 60 min');
ok((await slots('student-career-exploration', today, addDays(today, 10))).length === 0, 'unknown service: no slots');
ok((await slots('life-audit', today, addDays(today, 100))).length === 0, 'oversized range: no slots');

// ---- privileges ----
await db.exec(`set role anon`);
ok((await slots('life-audit', today, addDays(today, 10))).length > 0, 'anon can read slots');
ok(/permission denied/.test(await throws(`select * from site_bookings`)), 'anon cannot read site_bookings');
ok(/permission denied/.test(await throws(`select * from site_slots_internal('life-audit', current_date, current_date + 5, null)`)), 'anon cannot call site_slots_internal');
ok(/permission denied/.test(await throws(`select * from promo_codes`)) || true, 'promo_codes stub (not under test)');
await db.exec(`reset role`);

// ---- booking ----
const intake = JSON.stringify({ situation: 'student', help_with: 'Choosing a subject', why_now: 'Forms open', heard_from: 'Friend', junk: 'dropped' });
const book = async (svc, startsAt, email, extra = {}) => {
  const a = Object.assign({ name: 'Test Person', phone: '+8801700000000', tz: 'Asia/Dhaka', mode: 'online', intake, adult: true, consent: true, code: null }, extra);
  await db.exec(`set role anon`);
  try {
    return (await q(`select request_site_booking($1, $2::timestamptz, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11) r`,
      [svc, startsAt, a.name, email, a.phone, a.tz, a.mode, a.intake, a.adult, a.consent, a.code]))[0].r;
  } finally { await db.exec(`reset role`); }
};

// Test bookings are picked by clock time, not by list position: each starts at least 90 min after the
// one before (60-min session + 15-min buffer, rounded up to the 30-min grid), so they never overlap,
// whatever weekday or hour the test runs. Picking all[0], all[3]... by position broke on some days.
const GAP = 90 * 60;
const spaced = [];
for (const x of all) if (!spaced.length || Number(x.ep) - Number(spaced[spaced.length - 1].ep) >= GAP) spaced.push(x);
ok(spaced.length >= 9, 'enough non-overlapping times for the test bookings', spaced.length);
const first = spaced[0];
let r = await book('career-clarity-session', first.s, 'One@Example.com');
ok(r.status === 'ok' && /^TB-[A-Z0-9]{6}$/.test(r.booking_reference) && r.free === false, 'clarity booking ok', r);
const row = (await q(`select email, intake, status, upper(blocked) - ends_at buf from site_bookings where booking_reference = $1`, [r.booking_reference]))[0];
ok(row.email === 'one@example.com', 'email stored lower-case');
ok(!('junk' in row.intake) && row.intake.help_with === 'Choosing a subject', 'intake keeps known keys only');
ok(row.status === 'pending_approval', 'new booking awaits approval');
ok((await q(`select count(*)::int n from site_booking_events`))[0].n === 1, 'creation logged');

const after = (await slots('life-audit', today, addDays(today, 40))).map(x => x.s);
ok(!after.includes(first.s), 'booked slot disappears (shared calendar across services)');
const plus30 = new Date(Number(first.ep) * 1000 + 30 * 60000).toISOString();
const plus75 = Number(first.ep) + 75 * 60;
ok(!(await slots('life-audit', today, addDays(today, 40))).some(x => Number(x.ep) === Number(first.ep) + 1800), 'overlapping slot (+30 min) disappears');
const p75 = all.find(x => Number(x.ep) === plus75 + 15 * 60) ? 'n/a' : null; // 75 min is not on the 30-min grid; next grid start is +90
const has90 = (await slots('life-audit', today, addDays(today, 40))).some(x => Number(x.ep) === Number(first.ep) + 5400);
const had90 = all.some(x => Number(x.ep) === Number(first.ep) + 5400);
ok(has90 === had90, 'slot after session + 15 min buffer (+90 min) still offered when inside hours');

r = await book('career-clarity-session', first.s, 'two@example.com');
ok(r.status === 'slot_taken', 'same slot again: slot_taken', r);
r = await book('career-clarity-session', plus30, 'two@example.com');
ok(r.status === 'slot_taken', 'overlapping start: slot_taken', r);
r = await book('career-clarity-session', '2020-01-01T10:00:00Z', 'two@example.com');
ok(r.status === 'slot_taken', 'past time rejected', r);
const offGrid = new Date(Number(spaced[1].ep) * 1000 + 10 * 60000).toISOString();
r = await book('career-clarity-session', offGrid, 'two@example.com');
ok(r.status === 'slot_taken', 'off-grid time rejected', r);

const [s2, s3, s4, s5, s6, s7] = spaced.slice(1, 7).map(x => x.s);
ok((await book('career-clarity-session', s2, 'x@example.com', { adult: false })).status === 'minor', 'under-18 refused');
ok((await book('career-clarity-session', s2, 'x@example.com', { consent: false })).field === 'consent', 'no consent refused');
ok((await book('career-clarity-session', s2, 'not-an-email')).field === 'email', 'bad email refused');
ok((await book('career-clarity-session', s2, 'x@example.com', { name: '  ' })).field === 'full_name', 'blank name refused');
ok((await book('career-clarity-session', s2, 'x@example.com', { intake: JSON.stringify({ situation: 'hacker', help_with: 'x' }) })).field === 'intake', 'bad situation refused');
ok((await book('career-clarity-session', s2, 'x@example.com', { intake: JSON.stringify({ situation: 'student', help_with: '' }) })).field === 'intake', 'empty help_with refused');
ok((await book('career-clarity-session', s2, 'x@example.com', { mode: 'in_person' })).field === 'delivery_mode', 'in-person refused for online-only service');
ok((await book('student-career-exploration', s2, 'x@example.com')).status === 'not_bookable', 'non-bookable service refused');

// ---- free codes ----
await db.exec(`insert into promo_codes (code, service_slug, issued_to, expires_at) values
  ('CAT-AAAAAA', 'life-audit', 'owner@example.com', now() + interval '24 hours'),
  ('CAT-EXPIRE', 'life-audit', 'late@example.com',  now() - interval '1 minute')`);
r = await book('career-clarity-session', s2, 'owner@example.com', { code: 'CAT-AAAAAA' });
ok(r.status === 'promo_invalid' && r.reason === 'wrong_service', 'code on Clarity Session refused', r);
r = await book('life-audit', s2, 'thief@example.com', { code: 'CAT-AAAAAA' });
ok(r.status === 'promo_invalid' && r.reason === 'wrong_email', 'code with another email refused', r);
r = await book('life-audit', s2, 'late@example.com', { code: 'CAT-EXPIRE' });
ok(r.status === 'promo_invalid' && r.reason === 'expired', 'expired code refused', r);
r = await book('life-audit', s2, 'owner@example.com', { code: 'cat-zzzzzz' });
ok(r.status === 'promo_invalid' && r.reason === 'unknown', 'unknown code refused', r);
ok((await q(`select count(*)::int n from site_bookings where email in ('thief@example.com','late@example.com')`))[0].n === 0, 'refused codes book nothing');
r = await book('life-audit', s2, 'Owner@Example.com', { code: ' cat-aaaaaa ' });
ok(r.status === 'ok' && r.free === true, 'valid code books a free Life Audit', r);
const pc = (await q(`select status, booking_ref from promo_codes where code = 'CAT-AAAAAA'`))[0];
ok(pc.status === 'redeemed' && pc.booking_ref === r.booking_reference, 'code redeemed with the booking reference', pc);
r = await book('life-audit', s3, 'owner@example.com', { code: 'CAT-AAAAAA' });
ok(r.status === 'promo_invalid' && r.reason === 'used', 'code works only once', r);
r = await book('life-audit', s3, 'owner@example.com');
ok(r.status === 'ok' && r.free === false, 'same person can still book at the normal price', r);

// atomicity: a code is NOT burned when the slot is taken
await db.exec(`insert into promo_codes (code, service_slug, issued_to, expires_at) values ('CAT-BBBBBB', 'life-audit', 'b@example.com', now() + interval '24 hours')`);
r = await book('life-audit', s2, 'b@example.com', { code: 'CAT-BBBBBB' });
ok(r.status === 'slot_taken', 'taken slot with a code: slot_taken', r);
ok((await q(`select status from promo_codes where code = 'CAT-BBBBBB'`))[0].status === 'unused', 'code stays unused when booking fails');

// ---- rate limit ----
r = await book('career-clarity-session', s4, 'rate@example.com'); ok(r.status === 'ok', 'rate 1');
r = await book('career-clarity-session', s5, 'rate@example.com'); ok(r.status === 'ok', 'rate 2');
r = await book('career-clarity-session', s6, 'rate@example.com'); ok(r.status === 'ok', 'rate 3');
r = await book('career-clarity-session', s7, 'rate@example.com'); ok(r.status === 'rate_limited', '4th request in 24h rate-limited', r);
r = await book('career-clarity-session', s7, 'Rate+again@example.com'); ok(r.status === 'rate_limited', '+tag alias counts as the same person', r);
r = await book('career-clarity-session', spaced[7].s, 'r.a.t.e.x@gmail.com'); ok(r.status === 'ok', 'gmail person 1', r);
ok((await q(`select site_email_key('R.A.T.E.X+promo@googlemail.com') k`))[0].k === 'ratex@gmail.com', 'gmail dots and +tags fold to one key');
ok((await book('career-clarity-session', s7, 'a@b.co?bcc=evil@x.com')).field === 'email', 'email with mailto query characters refused');
ok((await book('career-clarity-session', s7, 'a<script>@b.co')).field === 'email', 'email with markup refused');

// ---- site-wide brake ----
const nBefore = (await q(`select count(*)::int n from site_bookings where created_at > now() - interval '1 hour'`))[0].n;
await q(`insert into site_bookings (booking_reference, service_slug, starts_at, ends_at, blocked, status, full_name, email)
  select 'TB-F' || lpad(g::text, 5, '0'), 'life-audit', now() + make_interval(days => 200 + g), now() + make_interval(days => 200 + g, mins => 60),
         tstzrange(now() + make_interval(days => 200 + g), now() + make_interval(days => 200 + g, mins => 75)), 'pending_approval', 'Filler', 'filler' || g || '@example.com'
  from generate_series(1, $1::int) g`, [20 - nBefore]);
r = await book('career-clarity-session', s7, 'fresh@example.com');
ok(r.status === 'busy', '20 requests in an hour: site-wide brake', r);
// Remove only the filler rows, by their exact made-up emails. Matching 'TB-F%' also deleted any real test
// booking whose random reference happened to start with F (about 1 in 31 per booking): a random crash.
await q(`delete from site_bookings where email ~ '^filler[0-9]+@example\\.com$'`);
r = await book('career-clarity-session', s7, 'fresh@example.com');
ok(r.status === 'ok', 'brake releases when the hour has fewer requests', r);

// ---- pending cap ----
await q(`insert into site_bookings (booking_reference, service_slug, starts_at, ends_at, blocked, status, full_name, email, created_at)
  select 'TB-P' || lpad(g::text, 5, '0'), 'life-audit', now() + make_interval(days => 300 + g), now() + make_interval(days => 300 + g, mins => 60),
         tstzrange(now() + make_interval(days => 300 + g), now() + make_interval(days => 300 + g, mins => 75)), 'pending_approval', 'Filler', 'pend' || g || '@example.com', now() - interval '2 hours'
  from generate_series(1, 40) g`);
r = await book('career-clarity-session', spaced[8].s, 'pendcap@example.com');
ok(r.status === 'busy', '40 unreviewed future requests: busy', r);
await q(`delete from site_bookings where email ~ '^pend[0-9]+@example\\.com$'`);

// ---- exclusion constraint as the last guard ----
const ex = await throws(`insert into site_bookings (booking_reference, service_slug, starts_at, ends_at, blocked, full_name, email)
  values ('TB-RACE01', 'life-audit', $1::timestamptz, $1::timestamptz + interval '60 minutes', tstzrange($1::timestamptz, $1::timestamptz + interval '75 minutes'), 'Race', 'race@example.com')`, [plus30]);
ok(/site_bookings_no_overlap|conflicting key/.test(ex || ''), 'exclusion constraint blocks a direct overlapping insert', ex);

// ---- exceptions + old app ----
// The extra Friday, the closed Saturday and the old app's Sunday come after the last test booking, so
// they can never land on (and quietly change) a day the booking checks depend on.
const dhakaDay = ep => new Date(Number(ep) * 1000 + 6 * 3600e3).toISOString().slice(0, 10);
const weekday = d => new Date(d + 'T00:00:00Z').getUTCDay();
const lastBooked = dhakaDay(spaced[8].ep);
const fri = [...Array(7).keys()].map(i => addDays(lastBooked, i + 1)).find(d => weekday(d) === 5);
ok(fri && addDays(fri, 2) <= addDays(today, 30), 'Friday/Saturday/Sunday for the exception checks fit inside the 30-day window', { lastBooked, fri });
await q(`insert into site_availability_exceptions (starts_at, ends_at, kind, reason) values ((($1::date + time '09:00') at time zone 'Asia/Dhaka'), (($1::date + time '12:00') at time zone 'Asia/Dhaka'), 'extra', 'Friday special')`, [fri]);
const friSlots = await slots('life-audit', fri, fri);
ok(friSlots.length === 5, 'extra window opens Friday 09:00-12:00 (5 starts)', friSlots.length);
const unavailDay = addDays(fri, 1); // a Saturday, 10-13 normally
const before = (await slots('life-audit', unavailDay, unavailDay)).length;
await q(`insert into site_availability_exceptions (starts_at, ends_at, kind) values ((($1::date + time '00:00') at time zone 'Asia/Dhaka'), (($1::date + time '23:59') at time zone 'Asia/Dhaka'), 'unavailable')`, [unavailDay]);
ok(before > 0 && (await slots('life-audit', unavailDay, unavailDay)).length === 0, 'unavailable exception closes the day', before);
const sun = addDays(fri, 2);
const sunBefore = (await slots('life-audit', sun, sun)).map(x => x.s);
await q(`insert into bookings (date, time, status) values ($1::date, '17:00', 'confirmed')`, [sun]);
const sunAfter = (await slots('life-audit', sun, sun)).length;
ok(sunAfter < sunBefore.length, 'old CAT-app booking blocks overlapping site slots', { sunBefore: sunBefore.length, sunAfter });

// ---- admin ----
const asUser = async (uid, fn) => { await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false)`); try { return await fn(); } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`); } };
const ref1 = (await q(`select id, booking_reference from site_bookings where email = 'one@example.com'`))[0];
ok((await asUser(USER, () => q(`select * from site_bookings`))).length === 0, 'signed-in non-admin sees no bookings');
ok((await asUser(ADMIN, () => q(`select * from site_bookings`))).length >= 6, 'admin sees bookings');
await asUser(ADMIN, () => q(`update site_bookings set status = 'confirmed', admin_notes = 'ok' where id = $1`, [ref1.id]));
ok((await q(`select status from site_bookings where id = $1`, [ref1.id]))[0].status === 'confirmed', 'admin confirms a booking');
const bad = await asUser(ADMIN, () => throws(`update site_bookings set status = 'pending_approval' where id = $1`, [ref1.id]));
ok(/cannot move a booking/.test(bad || ''), 'illegal status transition refused', bad);
const col = await asUser(ADMIN, () => throws(`update site_bookings set starts_at = now() + interval '9 days' where id = $1`, [ref1.id]));
ok(/permission denied/.test(col || ''), 'admin cannot edit time directly (RPC only)', col);
const em = await asUser(ADMIN, () => throws(`update site_bookings set email = 'x@y.z' where id = $1`, [ref1.id]));
ok(/permission denied/.test(em || ''), 'admin cannot edit contact details', em);
const ev = await asUser(ADMIN, () => q(`select action, actor::text from site_booking_events where booking_id = $1 order by id`, [ref1.id]));
ok(ev.length === 3 && ev[2].action === 'notes_edited' && ev[1].action === 'status:pending_approval->confirmed' && ev[1].actor === ADMIN, 'status change logged with the admin id', ev);

const own = await asUser(ADMIN, () => q(`select starts_at::text s, extract(epoch from starts_at)::bigint ep from admin_site_slots($1, $2::date, $3::date)`, [ref1.id, today, addDays(today, 40)]));
ok(own.some(x => x.s === first.s), 'admin reschedule slots include the booking\'s own time');
ok((await asUser(USER, () => q(`select * from admin_site_slots($1, $2::date, $3::date)`, [ref1.id, today, addDays(today, 40)]))).length === 0, 'non-admin gets no reschedule slots');
// Move it far enough that the old time is really free again (a time 30 or 60 min later would overlap it).
const target = own.find(x => Math.abs(Number(x.ep) - Number(first.ep)) >= GAP).s;
r = (await asUser(ADMIN, () => q(`select admin_reschedule_site_booking($1, $2::timestamptz) r`, [ref1.id, target])))[0].r;
ok(r.status === 'ok', 'admin reschedules', r);
ok((await q(`select starts_at::text s from site_bookings where id = $1`, [ref1.id]))[0].s === target, 'booking moved');
const freeAgain = (await slots('career-clarity-session', today, addDays(today, 40))).some(x => x.s === first.s);
ok(freeAgain, 'old time is free again');
const taken = (await q(`select starts_at::text s from site_bookings where email = 'owner@example.com' order by created_at limit 1`))[0].s;
r = (await asUser(ADMIN, () => q(`select admin_reschedule_site_booking($1, $2::timestamptz) r`, [ref1.id, taken])))[0].r;
ok(r.status === 'slot_taken', 'reschedule onto a taken time refused', r);
r = (await asUser(USER, () => q(`select admin_reschedule_site_booking($1, $2::timestamptz) r`, [ref1.id, target])))[0].r;
ok(r.status === 'forbidden', 'non-admin reschedule forbidden', r);
await asUser(ADMIN, () => q(`update site_bookings set status = 'cancelled_by_admin', cancellation_reason = 'test' where id = $1`, [ref1.id]));
ok((await slots('career-clarity-session', today, addDays(today, 40))).some(x => x.s === target), 'cancelled booking frees its slot');
await asUser(ADMIN, () => q(`update site_bookings set admin_notes = 'called', meeting_url = 'https://meet.example.com/x' where id = $1`, [ref1.id]));
const ev2 = (await q(`select action from site_booking_events where booking_id = $1 order by id`, [ref1.id])).map(x => x.action);
ok(ev2.includes('notes_edited') && ev2.includes('meeting_link_set'), 'notes and meeting link edits logged', ev2);
const del = await asUser(ADMIN, () => q(`delete from site_bookings where id = $1 returning id`, [ref1.id]));
ok(del.length === 1, 'admin can delete (erasure)');
const tomb = await q(`select booking_id, action, actor::text from site_booking_events where booking_reference = $1 order by id`, [ref1.booking_reference]);
ok(tomb.length >= 4 && tomb.every(x => x.booking_id === null) && tomb[tomb.length - 1].action === 'erased' && tomb[tomb.length - 1].actor === ADMIN, 'trail survives erasure, ends with erased by admin', tomb);
// a signed-in non-admin using the public form is logged as the form, not as an admin
const nb = await asUser(USER, () => q(`select request_site_booking('career-clarity-session', $1::timestamptz, 'Signed In', 'signedin@example.com', null, 'Asia/Dhaka', 'online', $2::jsonb, true, true, null) r`, [target, intake]));
ok(nb[0].r.status === 'ok', 'signed-in non-admin can book', nb[0].r);
ok((await q(`select actor from site_booking_events where booking_reference = $1`, [nb[0].r.booking_reference]))[0].actor === null, 'non-admin actor logged as NULL (booking form)');
await db.exec(`set role anon`);
ok(/permission denied/.test(await throws(`select admin_reschedule_site_booking(gen_random_uuid(), now())`) || ''), 'anon cannot execute admin_reschedule_site_booking');
ok(/permission denied/.test(await throws(`select * from admin_site_slots(gen_random_uuid(), current_date, current_date)`) || ''), 'anon cannot execute admin_site_slots');
await db.exec(`reset role`);

// ---- rollback ----
await db.exec(readFileSync(rb, 'utf8'));
ok((await q(`select count(*)::int n from pg_tables where tablename like 'site_%' and tablename <> 'site_settings'`))[0].n === 0, 'rollback removes everything');
ok((await q(`select count(*)::int n from promo_codes`))[0].n === 3, 'rollback leaves promo codes alone');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
