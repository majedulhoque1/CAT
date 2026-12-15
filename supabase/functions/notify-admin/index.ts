// notify-admin: phone notifications for THRIVEabl admins (Samir), sent as Web Push.
//
// Called two ways:
//  1. By the database (migration 0024) with the shared secret in x-notify-secret:
//       {kind:'inquiry'|'booking'|'assessment', id}  a new row arrived: alert every subscribed admin phone
//       {kind:'email_failed', id}                       a site report email failed (0025): always alerted
//       {kind:'sweep'}                                 every 15 min (pg_cron): 24 h nudges, morning summary, evening wins
//     The database sends ids only; this function reads the row itself with the service role.
//  2. By the admin app with the admin's own JWT: {kind:'ping', endpoint}  "Send me a test".
// Rules: each phone has its own switches and quiet hours. During quiet hours an alert is logged as
// 'held' and the next sweep after quiet hours sends one summary. Subscriptions the push service
// reports gone (404/410) are deleted. Never throws back to the caller; problems are logged.
import { importVapid, sendPush } from '../_shared/webpush.js'
import {
  prefsOf, wants, isQuiet, dhakaHour, inquiryAlert, bookingAlert, assessmentAlert, emailFailedAlert, nudgeAlert, digestAlert,
  pickWin, payloadOf, WIN_HOURS,
} from '../_shared/admin-alerts.js'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const NOTIFY_SECRET = Deno.env.get('NOTIFY_SECRET') ?? ''
const SITE_ORIGIN = 'https://thriveablfinal.vercel.app'
// The production site, its Vercel previews, and local testing.
const ORIGIN_RE = /^(https:\/\/thriveablfinal(-[a-z0-9]+)*(-majedul-hoque-shakils-projects)?\.vercel\.app|http:\/\/(127\.0\.0\.1|localhost):\d+)$/

type Row = Record<string, any>
type Sub = { id: string; user_id: string; endpoint: string; p256dh: string; auth: string; prefs: Row; quiet_start: number; quiet_end: number; failures: number }
type Alert = { kind: string; title: string; body: string; url: string; tag: string }

function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`
  try { return JSON.stringify(err) } catch { return String(err) }
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': ORIGIN_RE.test(origin) ? origin : SITE_ORIGIN,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  }
}
const json = (body: unknown, status: number, origin: string) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } })

// ---------- service-role REST ----------
async function db(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`db ${init.method ?? 'GET'} ${path.split('?')[0]} ${res.status}: ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}
const one = async (path: string) => { const r = await db(path); return Array.isArray(r) ? r[0] ?? null : null }
const inList = (ids: string[]) => `(${ids.map((i) => `"${String(i).replace(/"/g, '')}"`).join(',')})`

async function log(rows: Row[]) {
  if (!rows.length) return
  try { await db('admin_push_log', { method: 'POST', body: JSON.stringify(rows), headers: { Prefer: 'return=minimal' } }) }
  catch (err) { console.error('notify-admin: log write failed', describeError(err)) }
}

async function stats(): Promise<Row> {
  try { return (await db('rpc/admin_push_stats', { method: 'POST', body: '{}' })) ?? {} }
  catch (err) { console.error('notify-admin: stats failed', describeError(err)); return {} }
}

// ---------- sending ----------
let vapidPromise: Promise<any> | null = null
function vapid() {
  vapidPromise ??= importVapid({
    publicKey: Deno.env.get('VAPID_PUBLIC_KEY') ?? '',
    privateKey: Deno.env.get('VAPID_PRIVATE_KEY') ?? '',
    subject: Deno.env.get('VAPID_SUBJECT') ?? '',
  })
  return vapidPromise
}

// Sends one alert to one phone; cleans up dead subscriptions. Returns the HTTP status (0 = network).
async function deliver(sub: Sub, alert: Alert, badge: number | null): Promise<{ ok: boolean; status: number }> {
  const res = await sendPush(await vapid(), { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payloadOf(alert, badge ?? NaN), {
    ttl: alert.kind === 'win' ? 4 * 3600 : 86400,
    urgency: alert.kind === 'win' || alert.kind === 'assessment' ? 'low' : 'normal',
  })
  try {
    if (res.gone) await db(`admin_push_subscriptions?id=eq.${sub.id}`, { method: 'DELETE' })
    else if (res.ok) await db(`admin_push_subscriptions?id=eq.${sub.id}`, { method: 'PATCH', body: JSON.stringify({ last_ok_at: new Date().toISOString(), failures: 0 }) })
    else await db(`admin_push_subscriptions?id=eq.${sub.id}`, { method: 'PATCH', body: JSON.stringify({ failures: (sub.failures ?? 0) + 1 }) })
  } catch (err) { console.error('notify-admin: subscription update failed', describeError(err)) }
  if (!res.ok) console.error('notify-admin: push refused', alert.kind, res.status)
  return res
}

async function subscriptions(): Promise<Sub[]> {
  return (await db('admin_push_subscriptions?select=id,user_id,endpoint,p256dh,auth,prefs,quiet_start,quiet_end,failures')) ?? []
}

// A new row: send now, or hold it for the morning summary.
async function onNewRow(kind: string, alert: Alert, refId: string) {
  const subs = (await subscriptions()).filter((s) => wants(s, kind))
  if (!subs.length) return { sent: 0, held: 0 }
  const now = new Date()
  const badge = Number((await stats()).open_now)
  const rows: Row[] = []
  let sent = 0, held = 0
  await Promise.all(subs.map(async (s) => {
    if (isQuiet(now, s.quiet_start, s.quiet_end)) { rows.push({ subscription_id: s.id, kind, ref_id: refId, status: 'held' }); held++; return }
    const r = await deliver(s, alert, Number.isFinite(badge) ? badge : null)
    rows.push({ subscription_id: s.id, kind, ref_id: refId, status: r.ok ? 'sent' : 'failed', http_status: r.status })
    if (r.ok) sent++
  }))
  await log(rows)
  return { sent, held }
}

async function handleRow(kind: string, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { skipped: 'bad id' }
  if (kind === 'inquiry') {
    const row = await one(`inquiries?select=id,name,message,details,type&id=eq.${id}`)
    if (!row || row.type !== 'contact') return { skipped: 'not found' }
    return onNewRow(kind, inquiryAlert(row), id)
  }
  if (kind === 'booking') {
    const row = await one(`site_bookings?select=id,full_name,service_slug,starts_at,promo_code,status,price_amount,currency&id=eq.${id}`)
    if (!row) return { skipped: 'not found' }
    if (row.status === 'pending_payment') return { skipped: 'hold, not paid yet' }
    const svc = await one(`site_services?select=name&slug=eq.${encodeURIComponent(row.service_slug)}`)
    return onNewRow(kind, bookingAlert(row, svc?.name), id)
  }
  const row = await one(`assessment_submissions?select=submission_id,full_name,is_adult,email_status&submission_id=eq.${id}`)
  if (!row) return { skipped: 'not found' }
  if (kind === 'email_failed') {
    if (row.email_status !== 'failed') return { skipped: 'no longer failed' }
    return onNewRow(kind, emailFailedAlert(row), id)
  }
  return onNewRow('assessment', assessmentAlert(row), id)
}

// ---------- every 15 minutes ----------
async function sweep() {
  const now = new Date()
  const subs = await subscriptions()
  if (!subs.length) return { subs: 0 }
  const awake = subs.filter((s) => !isQuiet(now, s.quiet_start, s.quiet_end))
  const st = await stats()
  const badge = Number.isFinite(Number(st.open_now)) ? Number(st.open_now) : null
  const out: Row = { subs: subs.length, awake: awake.length }

  // 1. Morning summary: anything held during this phone's quiet hours.
  for (const s of awake) {
    const held: Row[] = (await db(`admin_push_log?select=id,kind&subscription_id=eq.${s.id}&status=eq.held`)) ?? []
    if (!held.length) continue
    const counts: Record<string, number> = {}
    for (const h of held) counts[h.kind] = (counts[h.kind] ?? 0) + 1
    const alert = digestAlert(counts)
    if (alert) {
      const r = await deliver(s, alert, badge)
      await log([{ subscription_id: s.id, kind: 'digest', status: r.ok ? 'sent' : 'failed', http_status: r.status }])
      if (!r.ok && !r.status) continue // network trouble: keep them held, try next sweep
    }
    await db(`admin_push_log?id=in.(${held.map((h) => Number(h.id)).join(',')})`, { method: 'PATCH', body: JSON.stringify({ status: 'digested' }), headers: { Prefer: 'return=minimal' } })
    out.digests = (out.digests ?? 0) + 1
  }

  // 2. Still waiting after 24 hours: one reminder per booking request, ever.
  const nudgeSubs = awake.filter((s) => prefsOf(s).nudges)
  if (nudgeSubs.length) {
    const since = new Date(now.getTime() - 7 * 86400e3).toISOString()
    const before = new Date(now.getTime() - 86400e3).toISOString()
    const waiting: Row[] = (await db(`site_bookings?select=id,full_name,service_slug,starts_at,created_at&status=in.(pending_approval,reschedule_requested,payment_review)&created_at=lt.${before}&created_at=gt.${since}&starts_at=gt.${now.toISOString()}`)) ?? []
    if (waiting.length) {
      const done: Row[] = (await db(`admin_push_log?select=ref_id&kind=eq.nudge&ref_id=in.${inList(waiting.map((w) => w.id))}`)) ?? []
      const fresh = waiting.filter((w) => !done.some((d) => d.ref_id === w.id))
      if (fresh.length) {
        const svcs: Row[] = (await db('site_services?select=slug,name')) ?? []
        const alert = nudgeAlert(fresh, Object.fromEntries(svcs.map((x) => [x.slug, x.name])))
        const rows: Row[] = []
        for (const s of nudgeSubs) {
          const r = await deliver(s, alert, badge)
          for (const w of fresh) rows.push({ subscription_id: s.id, kind: 'nudge', ref_id: w.id, status: r.ok ? 'sent' : 'failed', http_status: r.status })
        }
        await log(rows)
        out.nudged = fresh.length
      }
    }
  }

  // 3. Small win: Dhaka evening, at most one a day.
  const h = dhakaHour(now)
  const winSubs = awake.filter((s) => prefsOf(s).wins)
  if (winSubs.length && h >= WIN_HOURS[0] && h < WIN_HOURS[1]) {
    const local = new Date(now.getTime() + 6 * 3600e3) // Dhaka wall clock, read with getUTC*
    const dayStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 6 * 3600e3)
    const today: Row[] = (await db(`admin_push_log?select=id&kind=eq.win&status=eq.sent&created_at=gte.${dayStart.toISOString()}&limit=1`)) ?? []
    if (!today.length) {
      const sentKeys: Row[] = (await db('admin_push_log?select=ref_id&kind=eq.win&status=eq.sent')) ?? []
      const win = pickWin(st, sentKeys.map((k) => k.ref_id))
      if (win) {
        const rows: Row[] = []
        for (const s of winSubs) {
          const r = await deliver(s, win, badge)
          rows.push({ subscription_id: s.id, kind: 'win', ref_id: win.key, status: r.ok ? 'sent' : 'failed', http_status: r.status })
        }
        await log(rows)
        out.win = win.key
      }
    }
  }
  return out
}

// ---------- "Send me a test" from the app ----------
async function adminId(authHeader: string): Promise<string | null> {
  const u = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_ROLE_KEY, Authorization: authHeader } })
  const user = u.ok ? await u.json().catch(() => null) : null
  const uid = user?.id
  if (typeof uid !== 'string' || !/^[0-9a-f-]{36}$/i.test(uid)) return null
  const roles = await db(`user_roles?select=role&user_id=eq.${uid}&role=eq.admin&limit=1`)
  return Array.isArray(roles) && roles.length ? uid : null
}

async function ping(uid: string, endpoint: string) {
  const sub: Sub | null = await one(`admin_push_subscriptions?select=id,user_id,endpoint,p256dh,auth,prefs,quiet_start,quiet_end,failures&user_id=eq.${uid}&endpoint=eq.${encodeURIComponent(endpoint)}`)
  if (!sub) return { ok: false, code: 'not_subscribed' }
  const badge = Number((await stats()).open_now)
  const r = await deliver(sub, { kind: 'ping', title: 'Notifications are on 🔔', body: 'This is how new messages and booking requests will reach you.', url: '#/today', tag: 'ping' }, Number.isFinite(badge) ? badge : null)
  await log([{ subscription_id: sub.id, kind: 'ping', status: r.ok ? 'sent' : 'failed', http_status: r.status }])
  return { ok: r.ok, code: r.ok ? 'sent' : 'push_refused', status: r.status }
}

// ---------- entry ----------
Deno.serve(async (req) => {
  const origin = req.headers.get('origin') ?? ''
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(origin) })
  if (req.method !== 'POST') return json({ ok: false, code: 'method_not_allowed' }, 405, origin)
  let body: Row = {}
  try { body = await req.json() } catch { return json({ ok: false, code: 'bad_json' }, 400, origin) }
  const kind = String(body.kind ?? '')

  try {
    if (kind === 'ping') {
      const auth = req.headers.get('authorization') ?? ''
      const uid = /^Bearer\s+\S+/.test(auth) ? await adminId(auth) : null
      if (!uid) return json({ ok: false, code: 'forbidden' }, 403, origin)
      if (typeof body.endpoint !== 'string' || !/^https:\/\//.test(body.endpoint)) return json({ ok: false, code: 'bad_endpoint' }, 400, origin)
      const r = await ping(uid, body.endpoint)
      return json(r, r.ok ? 200 : r.code === 'not_subscribed' ? 404 : 502, origin)
    }

    const secret = req.headers.get('x-notify-secret') ?? ''
    if (!NOTIFY_SECRET || secret.length !== NOTIFY_SECRET.length || secret !== NOTIFY_SECRET) return json({ ok: false, code: 'forbidden' }, 403, origin)
    if (kind === 'sweep') return json({ ok: true, ...(await sweep()) }, 200, origin)
    if (kind === 'inquiry' || kind === 'booking' || kind === 'assessment' || kind === 'email_failed') return json({ ok: true, ...(await handleRow(kind, String(body.id ?? ''))) }, 200, origin)
    return json({ ok: false, code: 'unknown_kind' }, 400, origin)
  } catch (err) {
    console.error('notify-admin: failed', kind, describeError(err))
    return json({ ok: false, code: 'error' }, 200, origin) // 200 so pg_net does not log it as a transport failure
  }
})
