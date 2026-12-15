// Tests the wording and timing rules of Samir's phone alerts.
// Run: node supabase/functions/_shared/admin-alerts.test.mjs
import { fmtMoney, prefsOf, wants, emailFailedAlert, isQuiet, dhakaHour, clip, fmtSlot, inquiryAlert, bookingAlert, assessmentAlert, nudgeAlert, digestAlert, pickWin, payloadOf } from './admin-alerts.js'

let pass = 0, fail = 0
const ok = (c, name, extra) => { if (c) { pass++; console.log('PASS', name) } else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)) } }
const at = (dhakaHHMM) => new Date(`2026-12-14T${dhakaHHMM}:00+06:00`)

// quiet hours (Dhaka)
ok(dhakaHour(at('23:30')) === 23 && dhakaHour(at('00:10')) === 0, 'Dhaka hour')
ok(isQuiet(at('22:00'), 22, 8) && isQuiet(at('03:00'), 22, 8) && isQuiet(at('07:59'), 22, 8), 'quiet 22–8 covers 22:00, 03:00, 07:59')
ok(!isQuiet(at('08:00'), 22, 8) && !isQuiet(at('21:59'), 22, 8) && !isQuiet(at('13:00'), 22, 8), 'not quiet at 08:00, 21:59, 13:00')
ok(isQuiet(at('14:00'), 13, 15) && !isQuiet(at('15:00'), 13, 15), 'daytime quiet window 13–15')
ok(!isQuiet(at('03:00'), 8, 8), 'start = end means never quiet')
ok(isQuiet(at('23:00')) && !isQuiet(at('12:00')), 'defaults are 22–8')

// prefs
ok(JSON.stringify(prefsOf({})) === JSON.stringify({ messages: true, bookings: true, nudges: true, wins: true, tests: false }), 'default switches: tests off, rest on')
ok(prefsOf({ prefs: { tests: true, messages: 'yes', junk: true } }).tests === true && prefsOf({ prefs: { messages: 'yes' } }).messages === true && !('junk' in prefsOf({ prefs: { junk: true } })), 'prefs: booleans only, unknown keys dropped')

// clip
ok(clip('short') === 'short', 'short text kept')
const long = 'Hi, I wanted to ask whether the session can be in Bangla because my mother would also like to join and listen'
const c = clip(long, 90)
ok(c.length <= 90 && c.endsWith('…') && !c.includes('  ') && long.startsWith(c.slice(0, -1)), 'long text cut on a word, ends with …', c)
ok(clip('  many\n\n  spaces  ') === 'many spaces', 'whitespace folded')
ok(clip(null) === '', 'null → empty')

// times
ok(fmtSlot('2026-12-18T09:00:00Z') === 'Fri 18 Dec, 3:00 pm', 'slot in Dhaka time', fmtSlot('2026-12-18T09:00:00Z'))
ok(fmtSlot('nope') === '', 'bad date → empty')

// alerts
let a = inquiryAlert({ id: 'abc', name: 'Rina Akter', message: long, details: { topic: 'Career change' } })
ok(a.title === 'Rina Akter · Career change' && a.body === c && a.url === '#/inquiries/abc' && a.tag === 'inquiry-abc', 'message alert: name · topic, start of message, deep link', a)
a = inquiryAlert({ id: 'x', name: '', message: '', details: {} })
ok(a.title === 'New message from Someone' && a.body === 'Open to read it.', 'message alert without name/topic/text', a)
a = bookingAlert({ id: 'b1', full_name: 'Rina Akter', starts_at: '2026-12-18T09:00:00Z', promo_code: 'LIFE-1234' }, 'Life Audit')
ok(a.title === 'Booking request from Rina Akter' && a.body === 'Life Audit · Fri 18 Dec, 3:00 pm · free with code' && a.url === '#/bookings/b1', 'booking alert', a)
ok(!bookingAlert({ id: 'b2', full_name: 'X', starts_at: '2026-12-18T09:00:00Z' }, 'Career Clarity Session').body.includes('free'), 'paid booking: no "free with code"')
a = bookingAlert({ id: 'b3', full_name: 'Rina Akter', starts_at: '2026-12-18T09:00:00Z', status: 'payment_review', price_amount: 150000, currency: 'BDT' }, 'Career Clarity Session')
ok(a.title === 'Payment to check · Rina Akter' && a.body === '৳1,500 · Career Clarity Session · Fri 18 Dec, 3:00 pm' && a.url === '#/bookings/b3', 'payment alert: amount first', a)
a = bookingAlert({ id: 'b4', full_name: 'Rina', starts_at: '2026-12-18T09:00:00Z', status: 'payment_expired', price_amount: 2550, currency: 'USD' }, 'Life Audit')
ok(a.title.startsWith('Payment to check') && a.body.startsWith('$25.50') && a.body.endsWith('slot was taken, call them'), 'payment for a lost slot says so', a)
a = assessmentAlert({ submission_id: 's1', full_name: 'Tanvir', is_adult: true })
ok(a.title === 'Tanvir finished the test' && a.url === '#/results/s1', 'test alert', a)
ok(assessmentAlert({ submission_id: 's2', full_name: 'Kid', is_adult: false }).body.includes('Under 18'), 'under-18 test alert says no code')

// nudge
const svc = { 'life-audit': 'Life Audit' }
a = nudgeAlert([{ id: 'b1', full_name: 'Rina Akter', service_slug: 'life-audit', starts_at: '2026-12-18T09:00:00Z', created_at: '2026-12-12T00:00:00Z' }], svc)
ok(a.title === 'Rina Akter is still waiting for your answer' && a.body === 'Life Audit · Fri 18 Dec, 3:00 pm' && a.url === '#/bookings/b1', 'single nudge', a)
a = nudgeAlert([
  { id: '3', full_name: 'Zara Islam', created_at: '2026-12-12T03:00:00Z' },
  { id: '1', full_name: 'Rina Akter', created_at: '2026-12-12T01:00:00Z' },
  { id: '2', full_name: 'Tanvir Hasan', created_at: '2026-12-12T02:00:00Z' },
], svc)
ok(a.title === '3 people are still waiting for your answer' && a.body === 'Rina, Tanvir and 1 more asked for a session over a day ago.' && a.url === '#/bookings', 'grouped nudge, oldest first', a)

// digest
ok(digestAlert({}) === null, 'nothing held → no summary')
ok(digestAlert({ inquiry: 2, booking: 1 }).body === 'While you slept: 2 messages and 1 booking request.', 'summary of two kinds')
ok(digestAlert({ inquiry: 1, booking: 2, assessment: 3 }).body === 'While you slept: 1 message, 2 booking requests and 3 finished tests.', 'summary of three kinds')

// wins
const base = { today: '2026-12-14', week: '2026-12-14', month: '2026-12', tests_week: 0, tests_month: 0, best_prev_month: 0, booked_week: 0, arrived_today: 0, open_now: 0 }
ok(pickWin(base, []) === null, 'quiet day: no win')
let w = pickWin({ ...base, tests_month: 31, best_prev_month: 30, tests_week: 12 }, [])
ok(w.key === 'record-2026-12' && w.body.includes('31 people') && w.body.includes('December'), 'monthly record comes first', w)
w = pickWin({ ...base, tests_month: 31, best_prev_month: 30, tests_week: 12 }, ['record-2026-12'])
ok(w.key === 'tests-2026-12-14-10', 'record already sent → 10 tests this week', w)
ok(pickWin({ ...base, tests_month: 4, best_prev_month: 3 }, []) === null, 'record needs at least 5 tests')
ok(pickWin({ ...base, tests_month: 9, best_prev_month: 0 }, []) === null, 'first month ever is not a "record"')
ok(pickWin({ ...base, tests_week: 27 }, []).key === 'tests-2026-12-14-25', 'highest weekly milestone only')
ok(pickWin({ ...base, booked_week: 5 }, []).key === 'booked-2026-12-14-5', 'bookings milestone')
w = pickWin({ ...base, arrived_today: 3, open_now: 0 }, [])
ok(w.key === 'clear-2026-12-14' && w.body.includes('3 new ones'), 'all caught up', w)
ok(pickWin({ ...base, arrived_today: 3, open_now: 1 }, []) === null, 'not caught up → no win')
ok(pickWin({ ...base, arrived_today: 0, open_now: 0 }, []) === null, 'nothing arrived today → no "caught up"')

// payload
const pl = JSON.parse(payloadOf(inquiryAlert({ id: 'abc', name: 'R', message: 'hello there friend', details: {} }), 4))
ok(pl.t && pl.b && pl.u === '#/inquiries/abc' && pl.g === 'inquiry-abc' && pl.n === 4, 'payload: short keys + badge', pl)
ok(JSON.parse(payloadOf({ title: 'x', body: 'y', url: '#/', tag: 't' }, NaN)).n === null, 'unknown badge → null')

// report email failed (0025): always alerted, even with every switch off
const ef = emailFailedAlert({ submission_id: 'sid-1', full_name: 'Rina Akter' })
ok(ef.kind === 'email_failed' && ef.title === 'Report email to Rina Akter failed' && ef.url === '#/results/sid-1' && ef.tag === 'email-failed-sid-1', 'email-failed alert text + link', ef)
const allOff = { prefs: { messages: false, bookings: false, nudges: false, wins: false, tests: false } }
ok(wants(allOff, 'email_failed') && !wants(allOff, 'inquiry') && !wants(allOff, 'win'), 'email_failed ignores the switches; others obey them')
ok(wants({ prefs: {} }, 'inquiry') && !wants({ prefs: {} }, 'assessment'), 'defaults: messages on, tests off')
ok(digestAlert({ email_failed: 1 }).body === 'While you slept: 1 report email that failed.', 'digest counts a failed email', digestAlert({ email_failed: 1 }))
ok(digestAlert({ inquiry: 2, email_failed: 2 }).body === 'While you slept: 2 messages and 2 report emails that failed.', 'digest: messages + failed emails')

console.log(`\n${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
