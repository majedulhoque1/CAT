// thriveABL · report email (and optional PDF) for Career Assessment results.
//
// Used by submit-assessment (in the background, right after a test) and by
// resend-report (an admin's "Resend" button). Never throws: every outcome is
// written to the submission row (pdf_status / email_status), so a failure
// shows up in the admin app and, for site rows, as a phone alert (0025).
//
// Two templates, deliberately: the PDF targets headless Chrome at A4; the
// email targets Gmail/Outlook and carries the summary inline.
import { BF_LABELS, RI_LABELS, pct } from './assessment-core.js'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

// The final THRIVEabl marketing site: the links handed out for site results.
export const SITE_ORIGIN = 'https://thriveablfinal.vercel.app'

// One report email per address per day at most (Majedul, 2026-12-15): anyone
// can type a stranger's email into the test, so repeats must not flood them.
export const EMAIL_COOLDOWN_MS = 24 * 60 * 60 * 1000

export type Report = {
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

export type Scores = {
  bf: Record<string, number>
  ri: Record<string, number>
  wv: Record<string, number>
  mv: Record<string, number>
  hollandCode: string
  topValues: string[]
  topMotivators: string[]
}

// Server-side only: carries the code so the email can include it.
export type Promo =
  | { state: 'new' | 'existing'; code: string; expiresAt: string | null }
  | { state: 'used' }
  | { state: 'under_18' }

export type DeliveryContext = {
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

export type DeliveryResult = 'sent' | 'failed' | 'skipped'

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string
  ))
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

async function rest(path: string, init: RequestInit = {}): Promise<Response> {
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

export async function markDelivery(submissionId: string, patch: Record<string, unknown>): Promise<void> {
  const res = await rest(`/assessment_submissions?submission_id=eq.${submissionId}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
  if (!res.ok) console.error('report-email: markDelivery failed', await res.text().catch(() => ''))
}

/** True when report emails can actually go out (Resend key set). */
export function emailConfigured(): boolean {
  return !!Deno.env.get('RESEND_API_KEY')
}

/** Did this address get a report email in the last 24 hours? A failed lookup answers false (send). */
export async function sentRecently(email: string, now = Date.now()): Promise<boolean> {
  const since = new Date(now - EMAIL_COOLDOWN_MS).toISOString()
  try {
    const res = await rest(
      `/assessment_submissions?select=submission_id&gmail=eq.${encodeURIComponent(email)}&email_status=eq.sent&delivered_at=gt.${encodeURIComponent(since)}&limit=1`,
      { method: 'GET' },
    )
    if (!res.ok) return false
    const rows = await res.json()
    return Array.isArray(rows) && rows.length > 0
  } catch {
    return false
  }
}

/** A code still works: not used, and either no end date (codes never expire since 0027) or one in the future. */
export function isLiveCode(status: string, expiresAt: string | null | undefined): boolean {
  return status === 'unused' && (expiresAt == null || new Date(expiresAt).getTime() > Date.now())
}

/** The live code, if the email may carry one. */
export function liveCode(p: Promo | null | undefined): { code: string; expiresAt: string | null } | null {
  return p && (p.state === 'new' || p.state === 'existing') ? { code: p.code, expiresAt: p.expiresAt } : null
}

/** Booking link for site emails: with a live code it opens the Life Audit with the code filled in. */
export function siteBookingUrl(p: Promo | null | undefined): string {
  const live = liveCode(p)
  return live
    ? `${SITE_ORIGIN}/book?service=life-audit&code=${encodeURIComponent(live.code)}`
    : `${SITE_ORIGIN}/book`
}

const untilFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Dhaka', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
})
/** "3:00 pm on Tuesday 22 December 2026 (Bangladesh time)" */
export function untilText(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p: Record<string, string> = {}
  for (const x of untilFmt.formatToParts(d)) p[x.type] = x.value
  return `${p.hour}:${p.minute} ${String(p.dayPeriod || '').toLowerCase()} on ${p.weekday} ${p.day} ${p.month} ${p.year} (Bangladesh time)`
}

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
  const BF: Record<string, string> = BF_LABELS
  const RI: Record<string, string> = RI_LABELS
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
  <p style="font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#767676;">${ctx.site ? 'THRIVEabl &mdash; Career Assessment Results' : 'thriveABL &mdash; Career Identity Report'}</p>
  <h1>${escapeHtml(report.headline)}</h1>
  <p class="tagline">${escapeHtml(report.tagline)}</p>
  <p class="holland">HOLLAND CODE ${escapeHtml(scores.hollandCode)}</p>
  <p>Prepared for ${escapeHtml(name)}.</p>

  <h2>01 &middot; Big Five Personality</h2>
  <table>${scoreRows(scores.bf, BF)}</table>
  <p>${escapeHtml(report.personalitySummary)}</p>

  <h2>02 &middot; RIASEC Career Interests</h2>
  <table>${scoreRows(scores.ri, RI)}</table>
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

const BTN_DARK = 'display:inline-block;background:#0A0A0A;color:#FFFFFF;text-decoration:none;padding:12px 20px;font-size:14px;'
const BTN_LINE = 'display:inline-block;border:1px solid #0A0A0A;color:#0A0A0A;text-decoration:none;padding:12px 20px;font-size:14px;'

// Final-site email: the free Life Audit code, only when one is live, with a
// button that opens booking with the code already filled in.
function siteEmailBookingBlock(ctx: DeliveryContext): string {
  const live = liveCode(ctx.promo)
  const url = escapeHtml(siteBookingUrl(ctx.promo))
  if (!live) {
    return `<p style="font-size:14px;line-height:1.6;margin-top:20px;">If you would like to talk your results through, you can book a session whenever it suits you.</p>
    <p style="margin:16px 0;"><a href="${url}" style="${BTN_LINE}">See booking options</a></p>`
  }
  return `<div style="margin:24px 0;padding:16px 18px;border:1px solid #0A0A0A;">
      <p style="font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#767676;margin:0 0 6px;">Your free Life Audit</p>
      <p style="font-family:monospace;font-size:22px;letter-spacing:2px;margin:0 0 8px;">${escapeHtml(live.code)}</p>
      <p style="font-size:13px;line-height:1.6;margin:0 0 14px;">It works once, only with this email address, ${live.expiresAt ? `until ${escapeHtml(untilText(live.expiresAt))}` : 'and it doesn&rsquo;t expire. If you cancel before your session, it works again'}. The button below opens booking with the code already filled in.</p>
      <a href="${url}" style="${BTN_DARK}">Book your free Life Audit</a>
    </div>`
}

function siteFooter(): string {
  return `<p style="font-size:12px;line-height:1.6;color:#767676;margin-top:28px;border-top:1px solid #E5E5E5;padding-top:12px;">
      This address doesn&rsquo;t receive replies. To reach me, use the <a href="${SITE_ORIGIN}/contact" style="color:#767676;">contact page</a>.<br>
      Didn&rsquo;t take the THRIVEabl career test? You can ignore this email.
    </p>`
}

export function buildReportEmailHtml(ctx: DeliveryContext, hasPdf: boolean): string {
  const { report, scores, name, reportUrl, bookingUrl } = ctx
  if (ctx.site) {
    return `<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0A0A0A;">
    <p style="font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#767676;">THRIVEabl</p>
    <h1 style="font-size:20px;font-weight:500;margin:8px 0 4px;">${escapeHtml(report.headline)}</h1>
    <p style="font-style:italic;color:#3D3D3D;margin:0 0 16px;">${escapeHtml(report.tagline)}</p>
    <p style="font-size:14px;line-height:1.6;">Hi ${escapeHtml(name)}, here are your career assessment results.</p>
    <p style="font-size:14px;line-height:1.6;">${escapeHtml(report.integratedInsight)}</p>
    <p style="margin:24px 0;"><a href="${escapeHtml(reportUrl)}" style="${BTN_LINE}">Open your full results</a></p>
    ${hasPdf ? '<p style="font-size:13px;color:#3D3D3D;">A PDF copy is attached.</p>' : ''}
    ${siteEmailBookingBlock(ctx)}
    ${siteFooter()}
  </div>`
  }
  return `<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0A0A0A;">
    <p style="font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#767676;">thriveABL</p>
    <h1 style="font-size:20px;font-weight:500;margin:8px 0 4px;">${escapeHtml(report.headline)}</h1>
    <p style="font-style:italic;color:#3D3D3D;margin:0 0 16px;">${escapeHtml(report.tagline)}</p>
    <p style="font-family:monospace;letter-spacing:3px;margin:0 0 20px;">HOLLAND CODE ${escapeHtml(scores.hollandCode)}</p>
    <p style="font-size:14px;line-height:1.6;">Hi ${escapeHtml(name)}, your career identity report is ready.</p>
    <p style="font-size:14px;line-height:1.6;">${escapeHtml(report.integratedInsight)}</p>
    <p style="margin:24px 0;">
      <a href="${reportUrl}" style="${BTN_DARK}">View your full report</a>
    </p>
    ${hasPdf ? '<p style="font-size:13px;color:#3D3D3D;">A PDF copy is attached.</p>' : ''}
    <p style="font-size:14px;line-height:1.6;margin-top:20px;">Completing the assessment has unlocked priority booking for a free 30-minute Discovery Call.</p>
    <p style="margin:16px 0;">
      <a href="${bookingUrl}" style="${BTN_LINE}">Book your free call</a>
    </p>
  </div>`
}

export function emailSubject(ctx: DeliveryContext): string {
  if (!ctx.site) return `Your Career Identity Report — ${ctx.report.headline}`
  return liveCode(ctx.promo) ? 'Your career test results and free Life Audit code' : 'Your career assessment results'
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
      console.error('report-email: PDFShift returned', res.status, await res.text().catch(() => ''))
      return null
    }
    return new Uint8Array(await res.arrayBuffer())
  } catch (err) {
    clearTimeout(timer)
    console.error('report-email: PDFShift request failed', err)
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
    console.error('report-email: PDF upload failed', await res.text().catch(() => ''))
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
    subject: emailSubject(ctx),
    html: buildReportEmailHtml(ctx, !!pdfBase64),
  }
  if (coachEmail) body.bcc = [coachEmail]
  if (pdfBase64) {
    body.attachments = [{ filename: `THRIVEabl-Results-${ctx.scores.hollandCode}.pdf`, content: pdfBase64 }]
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      return { status: 'failed', error: `Resend ${res.status}: ${detail.slice(0, 300)}` }
    }
    const data = await res.json().catch(() => null) as { id?: string } | null
    return { status: 'sent', resendId: data?.id }
  } catch (err) {
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Renders the optional PDF and sends the report email, recording the outcome.
 * `skip`: record the email as skipped without sending (e.g. 'recent': this address
 * already got one in the last 24 hours). Site rows with no Resend key are recorded
 * as skipped, not failed, so a switched-off email never raises a failure alert.
 */
export async function deliver(ctx: DeliveryContext, opts: { skip?: string } = {}): Promise<DeliveryResult> {
  if (opts.skip) {
    await markDelivery(ctx.submissionId, { email_status: 'skipped', email_error: opts.skip })
    return 'skipped'
  }
  if (ctx.site && !emailConfigured()) {
    await markDelivery(ctx.submissionId, { email_status: 'skipped', email_error: 'email not switched on' })
    return 'skipped'
  }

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
  if (emailResult.status !== 'sent') {
    await markDelivery(ctx.submissionId, { email_status: 'failed', email_error: emailResult.error })
    return 'failed'
  }
  await markDelivery(ctx.submissionId, { email_status: 'sent', email_error: null, delivered_at: new Date().toISOString() })
  // The code went out by email: mark it sent so the admin's "Code to send" list stays honest.
  const live = ctx.site ? liveCode(ctx.promo) : null
  if (live) {
    const res = await rest(`/promo_codes?code=eq.${encodeURIComponent(live.code)}&sent_at=is.null`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ sent_at: new Date().toISOString() }),
    })
    if (!res.ok) console.error('report-email: marking the code sent failed', res.status)
  }
  return 'sent'
}
