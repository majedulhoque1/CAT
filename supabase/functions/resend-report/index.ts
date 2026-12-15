// resend-report: an admin re-sends one person's report email (the "Resend" button in the
// admin app's Results screen). Admin JWT only. Ignores the one-email-a-day rule on purpose:
// a person clicks it once, after the first email failed. Uses the same email as the
// automatic send (_shared/report-email.ts), including the live Life Audit code if any.
//   POST {submissionId}  ->  {ok, status: 'sent'|'failed'|'skipped', code?}
import { SITE_ORIGIN, deliver, emailConfigured, type Promo, type Report, type Scores } from '../_shared/report-email.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
// The production site, its Vercel previews, and local testing.
const ORIGIN_RE = /^(https:\/\/thriveablfinal(-[a-z0-9]+)*(-majedul-hoque-shakils-projects)?\.vercel\.app|http:\/\/(127\.0\.0\.1|localhost):\d+)$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Row = Record<string, any>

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

async function db(path: string): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`db GET ${path.split('?')[0]} ${res.status}: ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}
const one = async (path: string) => { const r = await db(path); return Array.isArray(r) ? r[0] ?? null : null }

async function isAdmin(authHeader: string): Promise<boolean> {
  const u = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_ROLE_KEY, Authorization: authHeader } })
  const user = u.ok ? await u.json().catch(() => null) : null
  const uid = user?.id
  if (typeof uid !== 'string' || !UUID_RE.test(uid)) return false
  const roles = await db(`user_roles?select=role&user_id=eq.${uid}&role=eq.admin&limit=1`)
  return Array.isArray(roles) && roles.length > 0
}

const list = (v: unknown): string[] => Array.isArray(v) ? v.map((x) => String(x)) : []

async function promoFor(row: Row): Promise<Promo | null> {
  if (row.source !== 'thriveabl_site') return null
  if (row.is_adult === false) return { state: 'under_18' }
  const c = await one(`promo_codes?select=code,status,expires_at&issued_to=eq.${encodeURIComponent(row.gmail)}&limit=1`)
  if (!c) return null
  const live = c.status === 'unused' && new Date(c.expires_at).getTime() > Date.now()
  return live ? { state: 'existing', code: c.code, expiresAt: c.expires_at } : { state: 'used' }
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin') ?? ''
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(origin) })
  if (req.method !== 'POST') return json({ ok: false, code: 'method_not_allowed' }, 405, origin)

  try {
    const auth = req.headers.get('authorization') ?? ''
    if (!/^Bearer\s+\S+/.test(auth) || !(await isAdmin(auth))) return json({ ok: false, code: 'forbidden' }, 403, origin)

    let body: Row = {}
    try { body = await req.json() } catch { return json({ ok: false, code: 'bad_json' }, 400, origin) }
    const sid = String(body.submissionId ?? '')
    if (!UUID_RE.test(sid)) return json({ ok: false, code: 'bad_id' }, 400, origin)
    if (!emailConfigured()) return json({ ok: false, code: 'email_off' }, 409, origin)

    const row = await one(`assessment_submissions?select=submission_id,public_token,full_name,gmail,source,is_adult,holland_code,big_five_scores,riasec_scores,top_values,top_motivators,headline,tagline,personality_summary,career_interest_summary,values_summary,motivation_summary,integrated_insight,development_note,career_matches,key_strengths&submission_id=eq.${sid}`)
    if (!row) return json({ ok: false, code: 'not_found' }, 404, origin)
    if (!row.gmail || !row.public_token) return json({ ok: false, code: 'no_email' }, 422, origin)

    const site = row.source === 'thriveabl_site'
    const report: Report = {
      headline: row.headline ?? '', tagline: row.tagline ?? '',
      personalitySummary: row.personality_summary ?? '', careerInterestSummary: row.career_interest_summary ?? '',
      valuesSummary: row.values_summary ?? '', motivationSummary: row.motivation_summary ?? '',
      integratedInsight: row.integrated_insight ?? '', developmentNote: row.development_note ?? '',
      careerMatches: list(row.career_matches), keyStrengths: list(row.key_strengths),
    }
    // Work-value and motivation scores are not stored; the email does not use them.
    const scores: Scores = {
      bf: row.big_five_scores ?? {}, ri: row.riasec_scores ?? {}, wv: {}, mv: {},
      hollandCode: row.holland_code ?? '', topValues: list(row.top_values), topMotivators: list(row.top_motivators),
    }
    const appOrigin = Deno.env.get('PUBLIC_SITE_ORIGIN') ?? ''
    const status = await deliver({
      submissionId: sid, publicToken: row.public_token, report, scores,
      name: row.full_name ?? '', email: row.gmail,
      reportUrl: site ? `${SITE_ORIGIN}/cat?r=${row.public_token}` : `${appOrigin}/r/${row.public_token}`,
      bookingUrl: site ? `${SITE_ORIGIN}/book` : `${appOrigin}/book?r=${row.public_token}`,
      site, promo: await promoFor(row),
    })
    return json({ ok: status === 'sent', status }, status === 'sent' ? 200 : 502, origin)
  } catch (err) {
    console.error('resend-report: failed', describeError(err))
    return json({ ok: false, code: 'error' }, 500, origin)
  }
})
