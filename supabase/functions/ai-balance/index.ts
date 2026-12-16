// ai-balance: OpenRouter spending and balance for the admin page. Admin only.
//
// The OpenRouter key never leaves the server: this function calls OpenRouter and returns
// numbers only (no key, no label).
//   - GET /api/v1/key with OPENROUTER_API_KEY (the key submit-assessment uses): what that key
//     has spent (all time, today, this week, this month, UTC) and its own limit, if one is set.
//   - GET /api/v1/credits with OPENROUTER_MANAGEMENT_KEY, only if that secret is set: the
//     account's credits bought and used, so the balance left. OpenRouter serves this to
//     management keys only, so without the secret the balance is reported as unknown.
// Admin check: the caller's own JWT identifies the user (GoTrue /auth/v1/user), then
// user_roles is read with the service role. Anyone else gets 403 and OpenRouter is not called.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const SITE_ORIGIN = 'https://www.thriveabl.com'
const EXTRA_ORIGINS = [SITE_ORIGIN, 'https://thriveabl.com', 'https://thriveablfinal.vercel.app']
const TIMEOUT_MS = 8000

function corsHeaders(origin: string): Record<string, string> {
  const allowed = (Deno.env.get('ALLOWED_ORIGINS') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const trusted = allowed.includes(origin) || EXTRA_ORIGINS.includes(origin)
  return {
    'Access-Control-Allow-Origin': trusted ? origin : SITE_ORIGIN,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  }
}

function json(body: unknown, status: number, origin: string): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } })
}

async function fetchJson(url: string, init: RequestInit): Promise<{ status: number; body: any } | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { ...init, signal: controller.signal })
    const body = await res.json().catch(() => null)
    return { status: res.status, body }
  } catch (err) {
    console.error('ai-balance: request failed', url.replace(/\?.*$/, ''), String(err))
    return null
  } finally {
    clearTimeout(timer)
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

async function isAdmin(authHeader: string): Promise<boolean> {
  const user = await fetchJson(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: authHeader },
  })
  const uid = user && user.status === 200 ? user.body?.id : null
  if (typeof uid !== 'string' || !/^[0-9a-f-]{36}$/i.test(uid)) return false
  const roles = await fetchJson(
    `${SUPABASE_URL}/rest/v1/user_roles?select=role&user_id=eq.${uid}&role=eq.admin&limit=1`,
    { headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` } },
  )
  return !!roles && roles.status === 200 && Array.isArray(roles.body) && roles.body.length > 0
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin') ?? ''
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(origin) })
  if (req.method !== 'POST') return json({ ok: false, code: 'method_not_allowed' }, 405, origin)

  const authHeader = req.headers.get('authorization') ?? ''
  if (!/^Bearer\s+\S+/.test(authHeader) || !(await isAdmin(authHeader))) {
    return json({ ok: false, code: 'forbidden' }, 403, origin)
  }

  const apiKey = Deno.env.get('OPENROUTER_API_KEY')
  const mgmtKey = Deno.env.get('OPENROUTER_MANAGEMENT_KEY')

  let key: Record<string, number | string | null> | null = null
  let keyError: string | null = null
  if (!apiKey) keyError = 'no_api_key'
  else {
    const r = await fetchJson('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${apiKey}` } })
    const d = r && r.status === 200 ? r.body?.data : null
    if (!d) keyError = r ? `openrouter_${r.status}` : 'openrouter_unreachable'
    else {
      key = {
        usage: num(d.usage),
        usage_daily: num(d.usage_daily),
        usage_weekly: num(d.usage_weekly),
        usage_monthly: num(d.usage_monthly),
        limit: num(d.limit),
        limit_remaining: num(d.limit_remaining),
        limit_reset: typeof d.limit_reset === 'string' ? d.limit_reset : null,
      }
    }
  }

  let account: Record<string, number | null> | null = null
  let accountError: string | null = null
  if (!mgmtKey) accountError = 'no_management_key'
  else {
    const r = await fetchJson('https://openrouter.ai/api/v1/credits', { headers: { Authorization: `Bearer ${mgmtKey}` } })
    const d = r && r.status === 200 ? r.body?.data : null
    const bought = num(d?.total_credits), used = num(d?.total_usage)
    if (bought == null || used == null) accountError = r ? `openrouter_${r.status}` : 'openrouter_unreachable'
    else account = { total_credits: bought, total_usage: used, balance: Math.round((bought - used) * 1e6) / 1e6 }
  }

  return json({ ok: true, checked_at: new Date().toISOString(), key, key_error: keyError, account, account_error: accountError }, 200, origin)
})
