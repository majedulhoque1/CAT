// What Samir's phone alerts say, and when they may be sent. Pure functions: no network, no database.
// Used by notify-admin; tested by admin-alerts.test.mjs.
// Times are Dhaka (UTC+6, no daylight saving).

export const DEFAULT_PREFS = Object.freeze({ messages: true, bookings: true, nudges: true, wins: true, tests: false })
export const PREF_FOR = { inquiry: 'messages', booking: 'bookings', assessment: 'tests', nudge: 'nudges', win: 'wins' }
// Kinds every subscribed phone gets, whatever its switches say (quiet hours still apply).
export const ALWAYS = new Set(['email_failed'])
/** Does this phone want this kind of alert? */
export function wants(sub, kind) { return ALWAYS.has(kind) || !!prefsOf(sub)[PREF_FOR[kind]] }

/** @returns {{ messages: boolean, bookings: boolean, nudges: boolean, wins: boolean, tests: boolean } & Record<string, boolean>} */
export function prefsOf(sub) {
  const p = (sub && typeof sub.prefs === 'object' && sub.prefs) || {}
  const out = {}
  for (const k of Object.keys(DEFAULT_PREFS)) out[k] = typeof p[k] === 'boolean' ? p[k] : DEFAULT_PREFS[k]
  return out
}

const DHAKA_MS = 6 * 3600 * 1000
export function dhakaHour(date) { return new Date(new Date(date).getTime() + DHAKA_MS).getUTCHours() }

// Quiet from `start` o'clock up to (not including) `end` o'clock, Dhaka time. start === end means never quiet.
export function isQuiet(date, start, end) {
  const s = Number.isInteger(start) ? start : 22, e = Number.isInteger(end) ? end : 8
  if (s === e) return false
  const h = dhakaHour(date)
  return s < e ? h >= s && h < e : h >= s || h < e
}

export function clip(text, n = 90) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (t.length <= n) return t
  const cut = t.slice(0, n - 1)
  const sp = cut.lastIndexOf(' ')
  return (sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:–-]+$/, '') + '…'
}

const nameOf = (v, fallback) => clip(String(v ?? '').trim(), 40) || fallback

const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })
export function fmtSlot(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = {}
  for (const x of fmt.formatToParts(d)) p[x.type] = x.value
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute} ${String(p.dayPeriod || '').toLowerCase()}`
}

// ---------- one alert per new row ----------
export function inquiryAlert(row) {
  const name = nameOf(row.name, 'Someone')
  const topic = clip(row.details && row.details.topic, 40)
  return {
    kind: 'inquiry',
    title: topic ? `${name} · ${topic}` : `New message from ${name}`,
    body: clip(row.message, 90) || 'Open to read it.',
    url: '#/inquiries/' + encodeURIComponent(row.id),
    tag: 'inquiry-' + row.id,
  }
}

/** Money as Samir writes it: ৳1,500 / $25. Amounts are minor units (poisha / cents). */
export function fmtMoney(amount, currency) {
  if (!Number.isFinite(Number(amount))) return ''
  const v = Number(amount) / 100
  const n = v.toLocaleString('en-US', v % 1 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 })
  return (currency === 'USD' ? '$' : '৳') + n
}

// A booking row says what Samir has to do: a payment to check (0026: 'payment_review', or money for a
// lost slot, 'payment_expired'), or a request to approve.
export function bookingAlert(row, serviceName) {
  const paid = row.status === 'payment_review' || row.status === 'payment_expired'
  const bits = [serviceName || 'Session', fmtSlot(row.starts_at)].filter(Boolean)
  if (row.promo_code) bits.push('free with code')
  if (paid) {
    const money = fmtMoney(row.price_amount, row.currency)
    if (money) bits.unshift(money)
    if (row.status === 'payment_expired') bits.push('slot was taken, call them')
  }
  return {
    kind: 'booking',
    title: paid ? `Payment to check · ${nameOf(row.full_name, 'someone')}` : `Booking request from ${nameOf(row.full_name, 'someone')}`,
    body: bits.join(' · '),
    url: '#/bookings/' + encodeURIComponent(row.id),
    tag: 'booking-' + row.id,
  }
}

export function assessmentAlert(row) {
  const adult = row.is_adult !== false
  return {
    kind: 'assessment',
    title: `${nameOf(row.full_name, 'Someone')} finished the test`,
    body: adult ? 'Their result is ready to open.' : 'Under 18, so no free code was sent.',
    url: '#/results/' + encodeURIComponent(row.submission_id ?? row.id),
    tag: 'assessment-' + (row.submission_id ?? row.id),
  }
}

// A report email did not go out: the person was told it is on its way, so Samir should resend it.
export function emailFailedAlert(row) {
  const name = nameOf(row.full_name, 'someone')
  return {
    kind: 'email_failed',
    title: `Report email to ${name} failed`,
    body: 'Their results did not reach their inbox. Open the result to resend it.',
    url: '#/results/' + encodeURIComponent(row.submission_id),
    tag: 'email-failed-' + row.submission_id,
  }
}

// ---------- still waiting (24 h) ----------
export function nudgeAlert(bookings, serviceNames) {
  const list = bookings.slice().sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
  if (list.length === 1) {
    const b = list[0]
    return {
      kind: 'nudge',
      title: `${nameOf(b.full_name, 'Someone')} is still waiting for your answer`,
      body: [serviceNames[b.service_slug] || 'Session', fmtSlot(b.starts_at)].filter(Boolean).join(' · '),
      url: '#/bookings/' + encodeURIComponent(b.id),
      tag: 'nudge',
    }
  }
  const names = list.slice(0, 2).map((b) => nameOf(b.full_name, 'someone').split(' ')[0])
  const more = list.length - names.length
  return {
    kind: 'nudge',
    title: `${list.length} people are still waiting for your answer`,
    body: names.join(', ') + (more ? ` and ${more} more` : '') + ' asked for a session over a day ago.',
    url: '#/bookings',
    tag: 'nudge',
  }
}

// ---------- morning summary of what quiet hours held back ----------
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
export function digestAlert(counts) {
  const parts = []
  if (counts.inquiry) parts.push(plural(counts.inquiry, 'message', 'messages'))
  if (counts.booking) parts.push(plural(counts.booking, 'booking request', 'booking requests'))
  if (counts.assessment) parts.push(plural(counts.assessment, 'finished test', 'finished tests'))
  if (counts.email_failed) parts.push(plural(counts.email_failed, 'report email that failed', 'report emails that failed'))
  if (!parts.length) return null
  const list = parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : parts[0]
  return { kind: 'digest', title: 'Good morning ☀️', body: `While you slept: ${list}.`, url: '#/today', tag: 'digest' }
}

// ---------- small wins: at most one a day, in the evening ----------
export const WIN_HOURS = [19, 22] // Dhaka, start inclusive, end exclusive
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

// stats: from admin_push_stats(). sentKeys: win keys already sent (any day).
export function pickWin(stats, sentKeys) {
  const sent = new Set(sentKeys || [])
  const s = stats || {}
  const out = []
  if (s.tests_month >= 5 && s.tests_month > (s.best_prev_month || 0) && s.best_prev_month > 0) {
    const m = MONTHS[Number(String(s.month).slice(5, 7)) - 1] || 'this month'
    out.push({ key: `record-${s.month}`, title: 'A new monthly record 🎉', body: `${s.tests_month} people have finished the test in ${m}, more than in any month before.`, url: '#/today' })
  }
  for (const m of [100, 50, 25, 10]) {
    if (s.tests_week >= m) { out.push({ key: `tests-${s.week}-${m}`, title: `${m} tests this week 🌱`, body: `${s.tests_week} people have finished the test since Monday.`, url: '#/results' }); break }
  }
  for (const m of [10, 5, 3]) {
    if (s.booked_week >= m) { out.push({ key: `booked-${s.week}-${m}`, title: `${m} sessions booked this week`, body: `${s.booked_week} sessions confirmed since Monday. Nice week.`, url: '#/bookings?v=upcoming' }); break }
  }
  if (s.arrived_today > 0 && s.open_now === 0) {
    out.push({ key: `clear-${s.today}`, title: 'All caught up ✓', body: `Every message and booking request has an answer. ${plural(s.arrived_today, 'new one', 'new ones')} came in today.`, url: '#/today' })
  }
  const w = out.find((x) => !sent.has(x.key))
  return w ? { kind: 'win', tag: 'win', ...w } : null
}

// What goes over the wire to the service worker (kept small: iOS caps payloads at 4 KB).
export function payloadOf(alert, badge) {
  return JSON.stringify({ t: alert.title, b: alert.body, u: alert.url, g: alert.tag, n: Number.isFinite(badge) ? badge : null })
}
