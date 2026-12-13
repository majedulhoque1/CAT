// thriveABL · submit-assessment
//
// Receives raw Likert responses + name + email. Scores server-side (never
// trusts client-supplied scores — see assessment-core.js validateResponses),
// persists the submission BEFORE calling the LLM (the lead is the asset; the
// network call is what's most likely to fail), returns the report for
// immediate render, then — in the background — renders a PDF, uploads it to
// private Storage, and emails it. Every external dependency degrades to "the
// user still has their report": see the plan's degradation matrix.
//
// Background delivery follows the pattern in
// D:\MIV ALL\Noree jewellery\nore-e-glow\supabase\functions\send-invoice\index.ts:
// ack fast, do the slow work in EdgeRuntime.waitUntil, never throw from a
// delivery helper.

import {
  RESPONSE_ITEM_META,
  BF_LABELS,
  RI_LABELS,
  validateResponses,
  computeScores,
  buildFallbackReport,
  deriveCareerMatches,
  pct,
} from '../_shared/assessment-core.js'

// The label tables are typed with fixed keys; the prompts look them up by the
// string keys of a scores object, so give them a string-keyed view.
const BF_LABEL_BY_KEY: Record<string, string> = BF_LABELS
const RI_LABEL_BY_KEY: Record<string, string> = RI_LABELS

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

// The final THRIVEabl marketing site. Single source of truth for the links we
// hand back (report + booking) when a submission comes from that site.
const SITE_ORIGIN = 'https://thriveablfinal.vercel.app'

// Origins that may call this function in addition to the ALLOWED_ORIGINS secret
// (same pattern as submit-skill-assessment): the live site and its local dev
// server. Kept in code so a missing secret edit cannot silently break the site.
const EXTRA_ORIGINS = [SITE_ORIGIN, 'http://127.0.0.1:5178', 'http://localhost:5178']

// Free Life Audit code: CAT- + 6 chars. No 0/O/1/I/L so it can be read aloud
// or typed from a screenshot without ambiguity.
const PROMO_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const PROMO_TTL_MS = 24 * 60 * 60 * 1000

// Words the site's voice never uses. A model reply containing one is discarded
// and the deterministic fallback is used instead.
const SITE_BANNED_RE = /game-?changer|unlock(?:ing)? your potential|supercharg|\b10x\b|leverag|seamless/i

type Report = {
  headline: string
  tagline: string
  personalitySummary: string
  careerInterestSummary: string
  valuesSummary: string
  motivationSummary: string
  integratedInsight: string
  developmentNote: string
  careerMatches: string[]
  keyStrengths: string[]
}

type Scores = {
  bf: Record<string, number>
  ri: Record<string, number>
  wv: Record<string, number>
  mv: Record<string, number>
  hollandCode: string
  topValues: string[]
  topMotivators: string[]
}

type SubmitBody = {
  version?: number
  responses?: Record<string, number>
  fullName?: string
  email?: string
  consent?: boolean
  turnstileToken?: string
  /** Why this run was started. Anything unrecognised falls back to self_serve. */
  intent?: string
  meta?: unknown
  /** 'thriveabl_site' = the final marketing site. Anything else is the CAT app. */
  source?: string
  /** Required boolean for site submissions (self-declared 18+). */
  isAdult?: boolean
}

// Server-side only: carries the code so deliver() can put it in the email.
// The code is NEVER sent back in the HTTP response (see toPublicPromo): anyone
// can type a victim's email, so the response must not reveal or burn their code.
type Promo =
  | { state: 'new' | 'existing'; code: string; expiresAt: string }
  | { state: 'used' }
  | { state: 'under_18' }

// What the browser receives. 'emailed' = a code was issued (or is still live)
// and has been sent to the address given; the response never contains it.
type PublicPromo =
  | { state: 'emailed'; expiresAt: string }
  | { state: 'used' }
  | { state: 'under_18' }

function toPublicPromo(p: Promo | null): PublicPromo | null {
  if (!p) return null
  if (p.state === 'new' || p.state === 'existing') return { state: 'emailed', expiresAt: p.expiresAt }
  return { state: p.state }
}

type DeliveryContext = {
  submissionId: string
  publicToken: string
  report: Report
  scores: Scores
  name: string
  email: string
  reportUrl: string
  bookingUrl: string
  /** Final-site submission: neutral copy, Life Audit code instead of a discovery call. */
  site?: boolean
  promo?: Promo | null
}

// ============================================================
// HTTP plumbing
// ============================================================

function corsHeaders(origin: string): Record<string, string> {
  const allowed = (Deno.env.get('ALLOWED_ORIGINS') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const trusted = allowed.length === 0 || allowed.includes(origin) || EXTRA_ORIGINS.includes(origin)
  const allowOrigin = trusted ? (origin || '*') : allowed[0]
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  }
}

function json(body: unknown, status: number, origin: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
  })
}

function clientIp(req: Request): string {
  const fwd = req.headers.get('x-forwarded-for')
  return fwd ? fwd.split(',')[0].trim() : 'unknown'
}

async function hashIp(ip: string, salt: string): Promise<string> {
  const data = new TextEncoder().encode(`${salt}:${ip}`)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string
  ))
}

function scheduleBackground(promise: Promise<unknown>): void {
  const rt = (globalThis as Record<string, unknown>).EdgeRuntime as
    | { waitUntil?: (p: Promise<unknown>) => void }
    | undefined
  if (rt?.waitUntil) rt.waitUntil(promise)
  else promise.catch((err) => console.error('submit-assessment: background task failed', err))
}

// ============================================================
// PostgREST (service role — never exposed to the browser)
// ============================================================

async function sbFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    },
  })
}

async function countSince(column: string, value: string, sinceIso: string): Promise<number> {
  const res = await sbFetch(
    `/assessment_submissions?select=id&${column}=eq.${encodeURIComponent(value)}&created_at=gt.${encodeURIComponent(sinceIso)}`,
    { method: 'GET', headers: { Prefer: 'count=exact', Range: '0-0' } },
  )
  const range = res.headers.get('content-range')
  if (!range) return 0
  const total = range.split('/')[1]
  return total === '*' || !total ? 0 : parseInt(total, 10)
}

async function insertSubmission(args: {
  submissionId: string
  submittedAt: string
  fullName: string
  email: string
  ipHash: string
  responses: Record<string, number>
  scores: Scores
  fallback: Report
  consent: boolean
  entryIntent: string
  /** Only set for final-site submissions; undefined leaves the column defaults alone. */
  site?: { isAdult: boolean }
}): Promise<{ publicToken: string } | null> {
  const { submissionId, submittedAt, fullName, email, ipHash, responses, scores, fallback, consent, entryIntent, site } = args

  const row = {
    submission_id: submissionId,
    submitted_at: submittedAt,
    full_name: fullName,
    gmail: email,
    holland_code: scores.hollandCode,
    report_source: 'fallback',
    headline: fallback.headline,
    tagline: fallback.tagline,
    personality_summary: fallback.personalitySummary,
    career_interest_summary: fallback.careerInterestSummary,
    values_summary: fallback.valuesSummary,
    motivation_summary: fallback.motivationSummary,
    integrated_insight: fallback.integratedInsight,
    development_note: fallback.developmentNote,
    career_matches: fallback.careerMatches,
    key_strengths: fallback.keyStrengths,
    big_five_scores: scores.bf,
    riasec_scores: scores.ri,
    top_values: scores.topValues,
    top_motivators: scores.topMotivators,
    responses,
    response_items: RESPONSE_ITEM_META.map((item) => ({ ...item, value: responses[item.id] })),
    ip_hash: ipHash,
    consent_at: consent ? submittedAt : null,
    entry_intent: entryIntent,
    // Only site rows carry the new columns, so the CAT app keeps working even
    // if this function is ever deployed ahead of migration 0020.
    ...(site ? { source: 'thriveabl_site', is_adult: site.isAdult } : {}),
  }

  const res = await sbFetch('/assessment_submissions', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(row),
  })
  if (!res.ok) {
    console.error('submit-assessment: insertSubmission failed', await res.text().catch(() => ''))
    return null
  }
  const data = await res.json()
  const inserted = Array.isArray(data) ? data[0] : data
  if (!inserted?.public_token) return null

  // Child rows are best-effort — the parent's `responses` jsonb is already the
  // full source of truth, so a failure here is logged, not fatal.
  const itemRows = RESPONSE_ITEM_META.map((item) => ({
    submission_id: submissionId,
    submitted_at: submittedAt,
    full_name: fullName,
    gmail: email,
    question_id: item.id,
    section_id: item.sectionId,
    section_label: item.sectionLabel,
    section_title: item.sectionTitle,
    question_order: item.questionOrder,
    prompt: item.prompt,
    value: responses[item.id],
  }))
  const itemsRes = await sbFetch('/assessment_response_items', { method: 'POST', body: JSON.stringify(itemRows) })
  if (!itemsRes.ok) console.error('submit-assessment: insert response_items failed', await itemsRes.text().catch(() => ''))

  return { publicToken: inserted.public_token as string }
}

function usageColumns(usage: LlmUsage | null) {
  return usage
    ? { llm_cost_usd: usage.costUsd, llm_prompt_tokens: usage.promptTokens, llm_completion_tokens: usage.completionTokens }
    : {}
}

// A billed call whose reply was not used (bad JSON, banned wording): the report
// stays the fallback, but the cost is still recorded.
async function recordUsageOnly(submissionId: string, usage: LlmUsage, latencyMs: number): Promise<void> {
  const res = await sbFetch(`/assessment_submissions?submission_id=eq.${submissionId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      llm_model: Deno.env.get('OPENROUTER_MODEL') || 'anthropic/claude-sonnet-5.5',
      llm_latency_ms: latencyMs,
      ...usageColumns(usage),
    }),
  })
  if (!res.ok) console.error('submit-assessment: recordUsageOnly failed', await res.text().catch(() => ''))
}

async function updateNarrative(submissionId: string, report: Report, latencyMs: number, usage: LlmUsage | null): Promise<void> {
  const patch = {
    ...usageColumns(usage),
    report_source: 'ai',
    headline: report.headline,
    tagline: report.tagline,
    personality_summary: report.personalitySummary,
    career_interest_summary: report.careerInterestSummary,
    values_summary: report.valuesSummary,
    motivation_summary: report.motivationSummary,
    integrated_insight: report.integratedInsight,
    development_note: report.developmentNote,
    career_matches: report.careerMatches,
    key_strengths: report.keyStrengths,
    llm_model: Deno.env.get('OPENROUTER_MODEL') || 'anthropic/claude-sonnet-5.5',
    llm_latency_ms: latencyMs,
  }
  const res = await sbFetch(`/assessment_submissions?submission_id=eq.${submissionId}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
  if (!res.ok) console.error('submit-assessment: updateNarrative failed', await res.text().catch(() => ''))
}

async function markDelivery(submissionId: string, patch: Record<string, unknown>): Promise<void> {
  const res = await sbFetch(`/assessment_submissions?submission_id=eq.${submissionId}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
  if (!res.ok) console.error('submit-assessment: markDelivery failed', await res.text().catch(() => ''))
}

// ============================================================
// Free Life Audit code (final-site submissions only)
// ============================================================

function randomPromoCode(): string {
  // Rejection sampling keeps every alphabet character equally likely.
  const limit = 256 - (256 % PROMO_ALPHABET.length)
  let out = ''
  while (out.length < 6) {
    const buf = crypto.getRandomValues(new Uint8Array(12))
    for (const b of buf) {
      if (b < limit && out.length < 6) out += PROMO_ALPHABET[b % PROMO_ALPHABET.length]
    }
  }
  return `CAT-${out}`
}

// Postgres error code only (e.g. 23505). Error bodies can echo the email, so
// they are never logged.
async function pgErrorCode(res: Response): Promise<string> {
  try {
    const parsed = JSON.parse(await res.text())
    return typeof parsed?.code === 'string' ? parsed.code : 'unknown'
  } catch {
    return 'unknown'
  }
}

type PromoRow = { code: string; status: string; expires_at: string }

async function readPromoByEmail(email: string): Promise<PromoRow | null> {
  const res = await sbFetch(
    `/promo_codes?select=code,status,expires_at&issued_to=eq.${encodeURIComponent(email)}&limit=1`,
    { method: 'GET' },
  )
  if (!res.ok) throw new Error(`promo read failed: HTTP ${res.status} pg=${await pgErrorCode(res)}`)
  const rows = await res.json()
  return Array.isArray(rows) && rows.length ? (rows[0] as PromoRow) : null
}

function promoFromRow(row: PromoRow): Promo {
  const live = row.status === 'unused' && new Date(row.expires_at).getTime() > Date.now()
  return live ? { state: 'existing', code: row.code, expiresAt: row.expires_at } : { state: 'used' }
}

// One code per email, ever. issued_to is UNIQUE in the database, so two
// simultaneous submissions resolve to a single winner and the loser re-reads the
// winner's row. Never throws: any failure becomes promo: null and the report
// still goes out.
async function resolvePromo(email: string, submissionId: string, isAdult: boolean): Promise<Promo | null> {
  if (!isAdult) return { state: 'under_18' }
  try {
    const existing = await readPromoByEmail(email)
    if (existing) return promoFromRow(existing)

    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomPromoCode()
      const expiresAt = new Date(Date.now() + PROMO_TTL_MS).toISOString()
      // on_conflict=issued_to + ignore-duplicates: a lost email race returns an
      // empty array (re-read below); a code collision surfaces as 409/23505 (retry).
      const res = await sbFetch('/promo_codes?on_conflict=issued_to', {
        method: 'POST',
        headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
        body: JSON.stringify({
          code,
          service_slug: 'life-audit',
          source: 'cat',
          submission_id: submissionId,
          issued_to: email,
          status: 'unused',
          expires_at: expiresAt,
        }),
      })
      if (res.ok) {
        const rows = await res.json().catch(() => [])
        if (Array.isArray(rows) && rows.length) {
          const row = rows[0] as PromoRow
          return { state: 'new', code: row.code, expiresAt: row.expires_at }
        }
        const winner = await readPromoByEmail(email)
        return winner ? promoFromRow(winner) : null
      }
      const pg = await pgErrorCode(res)
      if (res.status === 409 && pg === '23505') {
        // Code collision (retry with a new code) or an email race that surfaced
        // as a constraint error (the re-read settles it).
        const winner = await readPromoByEmail(email)
        if (winner) return promoFromRow(winner)
        continue
      }
      console.error('submit-assessment: promo insert failed', `HTTP ${res.status} pg=${pg}`)
      return null
    }
    console.error('submit-assessment: promo code collisions exhausted')
    return null
  } catch (err) {
    console.error('submit-assessment: resolvePromo failed', err instanceof Error ? err.message : String(err))
    return null
  }
}

// ============================================================
// Abuse gates
// ============================================================

async function verifyTurnstile(token: string | undefined, ip: string): Promise<boolean> {
  const secret = Deno.env.get('TURNSTILE_SECRET')
  if (!secret) return true // not configured -> skipped (dev / until enabled)
  if (!token) return false
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
    })
    const data = await res.json()
    return !!data.success
  } catch {
    return true // fail OPEN — a real lead beats a blocked one on a network hiccup
  }
}

// ============================================================
// OpenRouter — never throws; null means "use the fallback"
// ============================================================

function buildPrompt(scores: Scores): string {
  const { bf, ri, wv, mv, hollandCode, topValues, topMotivators } = scores
  // The scored shortlist is handed to the model as evidence, not decoration.
  // Without it the model tends to regress to the same safe, generic roles for
  // every profile, which is the exact failure the deterministic engine fixes.
  const shortlist = deriveCareerMatches(scores, 8) as string[]
  return `You are a senior career psychologist. Return ONLY valid JSON, no markdown, no backticks, no preamble.
Big Five (0-100%): ${Object.entries(bf).map(([k, v]) => `${BF_LABEL_BY_KEY[k]}=${pct(v)}%`).join(', ')}
RIASEC (0-100%): ${Object.entries(ri).map(([k, v]) => `${RI_LABEL_BY_KEY[k]}=${pct(v)}%`).join(', ')}
Top Holland Code: ${hollandCode}
Work Values (1-5): ${Object.entries(wv).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(', ')}
Top Values: ${topValues.join(', ')}
Motivation (1-5): ${Object.entries(mv).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(', ')}
Top Motivators: ${topMotivators.join(', ')}

Congruence-scored shortlist for THIS profile, best fit first: ${shortlist.join(', ')}.
Rules for careerMatches: return five roles that fit the scores above. Draw at least three of them from the shortlist, keeping its ordering sense; you may substitute up to two with a more specific or adjacent role ONLY if the scores clearly justify it. Never return generic filler such as "research associate", "program coordinator" or "strategy support analyst" unless the shortlist actually contains it. The five roles must be meaningfully different from each other.
Rules for keyStrengths: each strength must reference something specific to these scores — a named trait level, interest theme, value or driver — not a compliment that would fit anybody.

Return exactly: {"headline":"3-4 word career identity label","tagline":"One evocative sentence","personalitySummary":"2-3 sentences on Big Five","careerInterestSummary":"2-3 sentences on RIASEC","valuesSummary":"1-2 sentences","motivationSummary":"1-2 sentences","integratedInsight":"3-4 sentences synthesising all four dimensions","careerMatches":["role 1","role 2","role 3","role 4","role 5"],"keyStrengths":["strength 1","strength 2","strength 3"],"developmentNote":"1-2 sentences on growth edge"}`
}

// Final-site variant. Same evidence, different voice: American English, agency
// first, no identity label, no promises, no hype, no clinical language. The
// result is framed as one input for the reader's own reflection.
function buildSitePrompt(scores: Scores): string {
  const { bf, ri, wv, mv, hollandCode, topValues, topMotivators } = scores
  const shortlist = deriveCareerMatches(scores, 8) as string[]
  return `You are a thoughtful career guide writing for a calm, plain-spoken coaching practice. Return ONLY valid JSON, no markdown, no backticks, no preamble.
Big Five (0-100%): ${Object.entries(bf).map(([k, v]) => `${BF_LABEL_BY_KEY[k]}=${pct(v)}%`).join(', ')}
RIASEC (0-100%): ${Object.entries(ri).map(([k, v]) => `${RI_LABEL_BY_KEY[k]}=${pct(v)}%`).join(', ')}
Top Holland Code: ${hollandCode}
Work Values (1-5): ${Object.entries(wv).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(', ')}
Top Values: ${topValues.join(', ')}
Motivation (1-5): ${Object.entries(mv).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(', ')}
Top Motivators: ${topMotivators.join(', ')}

Congruence-scored shortlist for THIS profile, best fit first: ${shortlist.join(', ')}.

Voice and rules (all of them apply to every field):
- Write in American English (organize, prioritize, energized, fulfillment, well-being).
- Speak to the reader as "you". Put their agency first: describe what the scores may point to and what they can try next, in the spirit of helping them work it out for themselves. Never tell them who they are.
- A questionnaire result is one input for reflection, never a label, a diagnosis or a verdict. Use tentative wording ("may", "tends to", "you might test") and never an identity label such as "the Analyst" or "a Builder type".
- Never promise or imply a perfect career, a particular job, or a particular income.
- No therapy or clinical language (no diagnose, treat, disorder, symptoms, trauma, healing, mental health conditions).
- Do not use hype words or phrases such as game-changer, unlock your potential, supercharge, 10x, leverage or seamless. Keep it warm, specific and plain.
- careerMatches: five roles that fit the scores. Draw at least three from the shortlist; you may swap up to two for a more specific or adjacent role only if the scores clearly justify it. No generic filler. The five must be meaningfully different from each other. Present them as roles to explore, not as answers.
- keyStrengths: each strength must reference something specific to these scores (a named trait level, interest theme, value or driver), not a compliment that would fit anybody.
- headline: a neutral short title of 2-5 words, such as "Your results at a glance". It must NOT be a personality type, a career identity or a job title.

Depth (this is a detailed report, not a teaser):
- Ground every summary in the actual numbers. Name the specific scores and their level (Low = under 35%, Average = 35-65%, High = over 65%; for values and motivators, the 1-5 averages), and explain what that level may mean day to day at study or work.
- Explain how the scores combine (for example a High trait alongside a particular interest theme), not just each score on its own.
- If scores are close together or flat, say so plainly and explain what a balanced profile may mean (flexibility, and a need to test settings in real life). Never invent contrasts the numbers do not show.
- The integrated insight connects all four parts, names the main pattern and the main open question, and ends with one small, concrete thing the reader could try this week.
- careerMatches may add a short example in brackets when a role is broad, e.g. "Skilled trades technician (e.g. electrician)".
- keyStrengths: three or four short phrases (under 12 words each).

Return exactly: {"headline":"neutral short title","tagline":"One tentative sentence in the second person about what the overall pattern may point to, e.g. 'You may do your best work where…'; never a type or label","personalitySummary":"3-4 sentences on the Big Five, citing scores and levels","careerInterestSummary":"3-4 sentences on RIASEC and the Holland code, citing scores","valuesSummary":"2-3 sentences on the top work values and what they may mean for choosing a workplace","motivationSummary":"2-3 sentences on the top motivators and what keeps the reader going","integratedInsight":"4-6 sentences pulling the four parts together and ending with one small thing to try this week","careerMatches":["role 1","role 2","role 3","role 4","role 5"],"keyStrengths":["strength 1","strength 2","strength 3"],"developmentNote":"2-3 sentences on a growth edge, framed as an experiment to try"}`
}

// Strict whitelist + length caps — the model's only input is 34 numbers today,
// but escaping/capping stays load-bearing the moment a free-text question is
// ever added, and that's exactly when it'd otherwise be forgotten.
function parseReportJson(raw: string): Report | null {
  const cleaned = raw.replace(/```json|```/gi, '').trim()
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    const first = cleaned.indexOf('{')
    const last = cleaned.lastIndexOf('}')
    if (first === -1 || last === -1 || last <= first) return null
    try {
      parsed = JSON.parse(cleaned.slice(first, last + 1))
    } catch {
      return null
    }
  }

  const report: Partial<Report> = {}
  const textKeys: (keyof Report)[] = [
    'headline', 'tagline', 'personalitySummary', 'careerInterestSummary',
    'valuesSummary', 'motivationSummary', 'integratedInsight', 'developmentNote',
  ]
  for (const key of textKeys) {
    const value = parsed[key]
    if (typeof value !== 'string' || !value.trim()) return null
    report[key] = value.slice(0, key === 'headline' ? 80 : 1600) as never // room for the site's detailed (4-6 sentence) fields
  }
  for (const key of ['careerMatches', 'keyStrengths'] as const) {
    const value = parsed[key]
    if (!Array.isArray(value) || value.length === 0) return null
    report[key] = value.slice(0, 8).map((v) => String(v).slice(0, 140)) as never
  }
  return report as Report
}

// What one OpenRouter call cost. Kept even when the reply is rejected, because
// the call was still billed.
type LlmUsage = { costUsd: number | null; promptTokens: number | null; completionTokens: number | null }
type NarrativeResult = { report: Report | null; usage: LlmUsage | null }

function readUsage(data: unknown): LlmUsage | null {
  const u = (data as { usage?: Record<string, unknown> } | null)?.usage
  if (!u || typeof u !== 'object') return null
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return { costUsd: num(u.cost), promptTokens: num(u.prompt_tokens), completionTokens: num(u.completion_tokens) }
}

async function tryGenerateNarrative(scores: Scores, timeoutMs: number, site = false): Promise<NarrativeResult> {
  const apiKey = Deno.env.get('OPENROUTER_API_KEY')
  if (!apiKey) return { report: null, usage: null }
  const model = Deno.env.get('OPENROUTER_MODEL') || 'anthropic/claude-sonnet-5.5'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'system',
            content: site
              ? 'You are a thoughtful career guide. Respond with a single valid JSON object and nothing else — no markdown, no code fences, no preamble.'
              : 'You are a senior career psychologist. Respond with a single valid JSON object and nothing else — no markdown, no code fences, no preamble.',
          },
          { role: 'user', content: site ? buildSitePrompt(scores) : buildPrompt(scores) },
        ],
        temperature: 0.75,
        response_format: { type: 'json_object' },
      }),
      signal: controller.signal,
    })
    clearTimeout(timer)
    if (!res.ok) {
      console.error('submit-assessment: OpenRouter returned', res.status, await res.text().catch(() => ''))
      return { report: null, usage: null }
    }
    const data = await res.json()
    const usage = readUsage(data)
    const text = data?.choices?.[0]?.message?.content
    if (!text) return { report: null, usage }
    const parsed = parseReportJson(text)
    // Site voice is enforced, not just requested: a reply that slips a banned
    // word in is dropped and the deterministic fallback is used.
    if (parsed && site && SITE_BANNED_RE.test(JSON.stringify(parsed))) {
      console.error('submit-assessment: site narrative rejected (banned wording)')
      return { report: null, usage }
    }
    return { report: parsed, usage }
  } catch (err) {
    clearTimeout(timer)
    console.error('submit-assessment: OpenRouter request failed', err)
    return { report: null, usage: null }
  }
}

// ============================================================
// Delivery (background) — PDFShift + Resend, never throws.
// Two separate templates, deliberately: the PDF targets headless Chrome at
// A4; the email targets Gmail/Outlook and must carry the full report inline
// (not just "see attachment"), per the send-invoice precedent.
// ============================================================

function scoreRows(scores: Record<string, number>, labels: Record<string, string>): string {
  return Object.entries(scores)
    .sort((a, b) => b[1] - a[1])
    .map(([key, value]) => {
      const percent = pct(value)
      return `<tr>
        <td style="padding:4px 0;font-size:13px;">${escapeHtml(labels[key] ?? key)}</td>
        <td style="padding:4px 0;font-size:13px;font-family:monospace;text-align:right;">${percent}%</td>
      </tr>`
    })
    .join('')
}

function buildReportPdfHtml(ctx: DeliveryContext): string {
  const { report, scores, name } = ctx
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 24mm 20mm; }
  body { font-family: Helvetica, Arial, sans-serif; color: #0A0A0A; font-size: 12px; line-height: 1.5; }
  h1 { font-size: 22px; font-weight: 500; margin-bottom: 4px; }
  .tagline { font-style: italic; color: #3D3D3D; margin-bottom: 16px; }
  .holland { font-family: monospace; letter-spacing: 4px; font-size: 16px; margin-bottom: 24px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .08em; border-bottom: 1px solid #0A0A0A; padding-bottom: 4px; margin: 20px 0 8px; }
  table { width: 100%; border-collapse: collapse; }
  ul { margin: 4px 0 0 16px; padding: 0; }
</style></head>
<body>
  <p style="font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#767676;">thriveABL &mdash; ${ctx.site ? 'Career Assessment Results' : 'Career Identity Report'}</p>
  <h1>${escapeHtml(report.headline)}</h1>
  <p class="tagline">${escapeHtml(report.tagline)}</p>
  <p class="holland">HOLLAND CODE ${escapeHtml(scores.hollandCode)}</p>
  <p>Prepared for ${escapeHtml(name)}.</p>

  <h2>01 &middot; Big Five Personality</h2>
  <table>${scoreRows(scores.bf, BF_LABELS)}</table>
  <p>${escapeHtml(report.personalitySummary)}</p>

  <h2>02 &middot; RIASEC Career Interests</h2>
  <table>${scoreRows(scores.ri, RI_LABELS)}</table>
  <p>${escapeHtml(report.careerInterestSummary)}</p>

  <h2>Work Values</h2>
  <ul>${scores.topValues.map((v) => `<li>${escapeHtml(v)}</li>`).join('')}</ul>
  <p>${escapeHtml(report.valuesSummary)}</p>

  <h2>Motivation</h2>
  <ul>${scores.topMotivators.map((v) => `<li>${escapeHtml(v)}</li>`).join('')}</ul>
  <p>${escapeHtml(report.motivationSummary)}</p>

  <h2>Integrated Portrait</h2>
  <p>${escapeHtml(report.integratedInsight)}</p>

  <h2>${ctx.site ? 'Careers to explore' : 'Suggested Career Directions'}</h2>
  <ul>${report.careerMatches.map((v) => `<li>${escapeHtml(v)}</li>`).join('')}</ul>

  <h2>Key Strengths</h2>
  <ul>${report.keyStrengths.map((v) => `<li>${escapeHtml(v)}</li>`).join('')}</ul>

  <h2>Growth Edge</h2>
  <p>${escapeHtml(report.developmentNote)}</p>
</body></html>`
}

// Final-site email: the free Life Audit code, only when one was issued or is
// still live. No promise beyond what the code actually does.
function siteEmailBookingBlock(ctx: DeliveryContext): string {
  const p = ctx.promo
  const live = p && (p.state === 'new' || p.state === 'existing') ? p : null
  const hasCode = !!live
  const intro = live
    ? `<p style="font-size:14px;line-height:1.6;margin-top:20px;">Your free Life Audit code is <strong style="font-family:monospace;">${escapeHtml(live.code)}</strong>. It works once, with this email address, until ${escapeHtml(new Date(live.expiresAt).toUTCString())}.</p>`
    : `<p style="font-size:14px;line-height:1.6;margin-top:20px;">If you would like to talk your results through, you can book a session whenever it suits you.</p>`
  return `${intro}
    <p style="margin:16px 0;">
      <a href="${ctx.bookingUrl}" style="display:inline-block;border:1px solid #0A0A0A;color:#0A0A0A;text-decoration:none;padding:12px 20px;font-size:14px;">${hasCode ? 'Book your free Life Audit' : 'See booking options'}</a>
    </p>`
}

function buildReportEmailHtml(ctx: DeliveryContext, hasPdf: boolean): string {
  const { report, scores, name, reportUrl, bookingUrl } = ctx
  return `<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0A0A0A;">
    <p style="font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#767676;">thriveABL</p>
    <h1 style="font-size:20px;font-weight:500;margin:8px 0 4px;">${escapeHtml(report.headline)}</h1>
    <p style="font-style:italic;color:#3D3D3D;margin:0 0 16px;">${escapeHtml(report.tagline)}</p>
    <p style="font-family:monospace;letter-spacing:3px;margin:0 0 20px;">HOLLAND CODE ${escapeHtml(scores.hollandCode)}</p>
    <p style="font-size:14px;line-height:1.6;">Hi ${escapeHtml(name)}, your career identity report is ready.</p>
    <p style="font-size:14px;line-height:1.6;">${escapeHtml(report.integratedInsight)}</p>
    <p style="margin:24px 0;">
      <a href="${reportUrl}" style="display:inline-block;background:#0A0A0A;color:#FFFFFF;text-decoration:none;padding:12px 20px;font-size:14px;">View your full report</a>
    </p>
    ${hasPdf ? '<p style="font-size:13px;color:#3D3D3D;">A PDF copy is attached.</p>' : ''}
    ${ctx.site ? siteEmailBookingBlock(ctx) : `<p style="font-size:14px;line-height:1.6;margin-top:20px;">Completing the assessment has unlocked priority booking for a free 30-minute Discovery Call.</p>
    <p style="margin:16px 0;">
      <a href="${bookingUrl}" style="display:inline-block;border:1px solid #0A0A0A;color:#0A0A0A;text-decoration:none;padding:12px 20px;font-size:14px;">Book your free call</a>
    </p>`}
  </div>`
}

async function tryRenderPdf(html: string): Promise<Uint8Array | null> {
  const apiKey = Deno.env.get('PDFSHIFT_API_KEY')
  if (!apiKey) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  try {
    const res = await fetch('https://api.pdfshift.io/v3/convert/pdf', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${btoa(`api:${apiKey}`)}` },
      body: JSON.stringify({ source: html, format: 'A4' }),
      signal: controller.signal,
    })
    clearTimeout(timer)
    if (!res.ok) {
      console.error('submit-assessment: PDFShift returned', res.status, await res.text().catch(() => ''))
      return null
    }
    return new Uint8Array(await res.arrayBuffer())
  } catch (err) {
    clearTimeout(timer)
    console.error('submit-assessment: PDFShift request failed', err)
    return null
  }
}

async function uploadPdf(submissionId: string, bytes: Uint8Array): Promise<string | null> {
  const path = `${submissionId}.pdf`
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/reports/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/pdf',
      'x-upsert': 'true',
    },
    // A Uint8Array over a plain ArrayBuffer is a valid fetch body; the PDF
    // bytes are typed ArrayBufferLike, so copy into one (a few hundred KB).
    body: new Uint8Array(bytes),
  })
  if (!res.ok) {
    console.error('submit-assessment: PDF upload failed', await res.text().catch(() => ''))
    return null
  }
  return path
}

async function trySendEmail(
  ctx: DeliveryContext,
  pdfBase64: string | null,
): Promise<{ status: 'sent' | 'failed'; error?: string; resendId?: string }> {
  const apiKey = Deno.env.get('RESEND_API_KEY')
  if (!apiKey) return { status: 'failed', error: 'RESEND_API_KEY not set' }

  const fromEmail = Deno.env.get('FROM_EMAIL') || 'thriveABL <onboarding@resend.dev>'
  const coachEmail = Deno.env.get('COACH_EMAIL')

  const body: Record<string, unknown> = {
    from: fromEmail,
    to: [ctx.email],
    subject: ctx.site ? 'Your career assessment results' : `Your Career Identity Report — ${ctx.report.headline}`,
    html: buildReportEmailHtml(ctx, !!pdfBase64),
  }
  if (coachEmail) body.bcc = [coachEmail]
  if (pdfBase64) {
    body.attachments = [{ filename: `thriveABL-Report-${ctx.scores.hollandCode}.pdf`, content: pdfBase64 }]
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      return { status: 'failed', error: `Resend ${res.status}: ${detail}` }
    }
    const data = await res.json().catch(() => null) as { id?: string } | null
    return { status: 'sent', resendId: data?.id }
  } catch (err) {
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) }
  }
}

async function deliver(ctx: DeliveryContext): Promise<void> {
  const pdfBytes = await tryRenderPdf(buildReportPdfHtml(ctx))
  let pdfBase64: string | null = null

  if (pdfBytes) {
    const path = await uploadPdf(ctx.submissionId, pdfBytes)
    if (path) {
      pdfBase64 = bytesToBase64(pdfBytes)
      await markDelivery(ctx.submissionId, { pdf_status: 'rendered', pdf_path: path })
    } else {
      await markDelivery(ctx.submissionId, { pdf_status: 'failed', pdf_error: 'storage upload failed' })
    }
  } else {
    const configured = !!Deno.env.get('PDFSHIFT_API_KEY')
    await markDelivery(ctx.submissionId, {
      pdf_status: configured ? 'failed' : 'skipped',
      pdf_error: configured ? 'PDFShift render failed' : null,
    })
  }

  const emailResult = await trySendEmail(ctx, pdfBase64)
  if (emailResult.status === 'sent') {
    await markDelivery(ctx.submissionId, { email_status: 'sent', delivered_at: new Date().toISOString() })
  } else {
    await markDelivery(ctx.submissionId, { email_status: 'failed', email_error: emailResult.error })
  }
}

// ============================================================
// Entry point
// ============================================================

Deno.serve(async (req: Request): Promise<Response> => {
  const origin = req.headers.get('origin') ?? ''
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) })
  if (req.method !== 'POST') return json({ ok: false, code: 'method_not_allowed' }, 405, origin)

  const raw = await req.text()
  if (raw.length > 32 * 1024) return json({ ok: false, code: 'invalid_body' }, 400, origin)

  let body: SubmitBody
  try {
    body = JSON.parse(raw)
  } catch {
    return json({ ok: false, code: 'invalid_body' }, 400, origin)
  }
  if (!body || typeof body !== 'object' || !body.responses || typeof body.responses !== 'object') {
    return json({ ok: false, code: 'invalid_body' }, 400, origin)
  }

  // Final-site submissions must state the 18+ answer as a real boolean: the
  // server, not the browser, decides whether a code may be issued.
  const isSite = body.source === 'thriveabl_site'
  if (isSite && typeof body.isAdult !== 'boolean') {
    return json({ ok: false, code: 'invalid_body' }, 400, origin)
  }

  const fullName = String(body.fullName ?? '').trim()
  const email = String(body.email ?? '').trim().toLowerCase()
  if (!fullName || fullName.length < 2 || fullName.length > 120) {
    return json({ ok: false, code: 'invalid_name' }, 400, origin)
  }
  if (!EMAIL_RE.test(email)) {
    return json({ ok: false, code: 'invalid_email' }, 400, origin)
  }

  const validation = validateResponses(body.responses)
  if (!validation.ok) {
    const { missing, invalid, unknown } = validation
    return json({ ok: false, code: 'incomplete_responses', missing, invalid, unknown }, 422, origin)
  }

  // Abuse gates — with the pre-assessment email gate gone, anyone who finishes
  // 34 taps now triggers a billable LLM call, so this is load-bearing, not optional.
  const ip = clientIp(req)
  const ipHash = await hashIp(ip, Deno.env.get('IP_HASH_SALT') ?? '')

  if (!(await verifyTurnstile(body.turnstileToken, ip))) {
    return json({ ok: false, code: 'captcha_failed' }, 403, origin)
  }

  const ipCount = await countSince('ip_hash', ipHash, new Date(Date.now() - 60 * 60 * 1000).toISOString())
  if (ipCount >= 5) return json({ ok: false, code: 'rate_limited', retryAfterSeconds: 3600 }, 429, origin)

  const emailCount = await countSince('gmail', email, new Date(Date.now() - 10 * 60 * 1000).toISOString())
  if (emailCount >= 2) return json({ ok: false, code: 'rate_limited', retryAfterSeconds: 600 }, 429, origin)

  // Score server-side. The client scorers default a missing answer to a
  // neutral value, which yields a plausible but fabricated profile — this is
  // why validation above rejects incomplete payloads before we ever get here.
  const scores = computeScores(body.responses) as Scores
  const fallback = buildFallbackReport(scores) as Report
  // The site never presents the result as an identity label, so the stored
  // fallback headline is a neutral title instead of "Hands-On Builder" etc.
  if (isSite) fallback.headline = 'Your career assessment results'

  // Allow-list, not passthrough: the column has a CHECK constraint (0017) and
  // an unrecognised value would fail the insert, losing a completed assessment
  // over a query-string typo.
  const entryIntent = body.intent === 'discovery_call' ? 'discovery_call' : 'self_serve'

  const submissionId = crypto.randomUUID()
  const submittedAt = new Date().toISOString()
  const inserted = await insertSubmission({
    submissionId, submittedAt, fullName, email, ipHash,
    responses: body.responses, scores, fallback, consent: !!body.consent,
    entryIntent,
    site: isSite ? { isAdult: body.isAdult === true } : undefined,
  })
  if (!inserted) return json({ ok: false, code: 'persist_failed' }, 500, origin)

  // Site only, and only after the submission is saved: decide the free Life
  // Audit code. Done before the slow LLM call so a timeout there cannot lose it.
  // resolvePromo never throws; null means "report still succeeds, no code info".
  let promo: Promo | null | undefined
  if (isSite) promo = await resolvePromo(email, submissionId, body.isAdult === true)

  const timeoutMs = parseInt(Deno.env.get('LLM_TIMEOUT_MS') ?? '25000', 10)
  const startedAt = Date.now()
  const { report: ai, usage } = await tryGenerateNarrative(scores, timeoutMs, isSite)
  if (ai) await updateNarrative(submissionId, ai, Date.now() - startedAt, usage)
  else if (usage) await recordUsageOnly(submissionId, usage, Date.now() - startedAt)

  const report = ai ?? fallback
  const reportSource = ai ? 'ai' : 'fallback'

  let reportUrl: string
  let bookingUrl: string
  if (isSite) {
    // No code in any URL we return: the code travels by email only.
    reportUrl = `${SITE_ORIGIN}/cat.html?r=${inserted.publicToken}`
    bookingUrl = `${SITE_ORIGIN}/book.html`
  } else {
    const siteOrigin = Deno.env.get('PUBLIC_SITE_ORIGIN') ?? ''
    reportUrl = `${siteOrigin}/r/${inserted.publicToken}`
    bookingUrl = `${siteOrigin}/book?r=${inserted.publicToken}`
  }

  scheduleBackground(deliver({
    submissionId, publicToken: inserted.publicToken, report, scores,
    name: fullName, email, reportUrl, bookingUrl,
    site: isSite, promo,
  }))

  return json({
    ok: true,
    submissionId,
    reportToken: inserted.publicToken,
    reportUrl,
    bookingUrl,
    reportSource,
    report,
    scores: {
      bf: scores.bf, ri: scores.ri, hollandCode: scores.hollandCode,
      topValues: scores.topValues, topMotivators: scores.topMotivators,
    },
    delivery: { email: 'queued' },
    // Absent (not null) for CAT-app callers; null only when the code step failed.
    ...(promo !== undefined ? { promo: toPublicPromo(promo) } : {}),
  }, 200, origin)
})
