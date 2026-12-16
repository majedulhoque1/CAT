// Tests the report email for site results (no network).
// Run: cd supabase/functions && npx deno test -A _shared/report-email.deno.test.ts
import { buildReportEmailHtml, emailSubject, isLiveCode, liveCode, siteBookingUrl, untilText, type DeliveryContext } from './report-email.ts'

function eq(a: unknown, b: unknown, msg: string) {
  if (a !== b) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
}
function has(s: string, part: string, msg: string) {
  if (!s.includes(part)) throw new Error(`${msg}: missing ${JSON.stringify(part)}`)
}
function lacks(s: string, part: string, msg: string) {
  if (s.includes(part)) throw new Error(`${msg}: should not contain ${JSON.stringify(part)}`)
}

const base: DeliveryContext = {
  submissionId: 'sid', publicToken: 'tok123',
  report: {
    headline: 'Your career assessment results', tagline: 'A <b>tentative</b> pattern',
    personalitySummary: '', careerInterestSummary: '', valuesSummary: '', motivationSummary: '',
    integratedInsight: 'You light up when you build things.', developmentNote: '',
    careerMatches: [], keyStrengths: [],
  },
  scores: { bf: {}, ri: {}, wv: {}, mv: {}, hollandCode: 'RIA', topValues: [], topMotivators: [] },
  name: 'Rina <script>', email: 'rina@example.com',
  reportUrl: 'https://thriveablfinal.vercel.app/cat?r=tok123', bookingUrl: 'https://thriveablfinal.vercel.app/book',
  site: true,
}
const withCode: DeliveryContext = { ...base, promo: { state: 'new', code: 'CAT-ABC234', expiresAt: '2026-12-22T09:00:00Z' } }

Deno.test('booking link carries the live code, and only a live code', () => {
  eq(siteBookingUrl(withCode.promo), 'https://thriveablfinal.vercel.app/book?service=life-audit&code=CAT-ABC234', 'new code')
  eq(siteBookingUrl({ state: 'existing', code: 'CAT-XY2345', expiresAt: '2026-12-22T09:00:00Z' }), 'https://thriveablfinal.vercel.app/book?service=life-audit&code=CAT-XY2345', 'existing code')
  eq(siteBookingUrl({ state: 'used' }), 'https://thriveablfinal.vercel.app/book', 'used')
  eq(siteBookingUrl({ state: 'under_18' }), 'https://thriveablfinal.vercel.app/book', 'under 18')
  eq(siteBookingUrl(null), 'https://thriveablfinal.vercel.app/book', 'no promo')
  eq(liveCode({ state: 'used' }), null, 'used is not live')
})

Deno.test('expiry reads in Bangladesh time', () => {
  eq(untilText('2026-12-22T09:00:00Z'), '3:00 pm on Tuesday 22 December 2026 (Bangladesh time)', 'until text')
  eq(untilText('nonsense'), '', 'bad date')
})

Deno.test('site email with a code: code, one-tap link, footer, escaping', () => {
  const html = buildReportEmailHtml(withCode, false)
  has(html, 'CAT-ABC234', 'code shown')
  has(html, 'href="https://thriveablfinal.vercel.app/book?service=life-audit&amp;code=CAT-ABC234"', 'pre-filled booking link')
  has(html, 'Book your free Life Audit', 'button text')
  has(html, '3:00 pm on Tuesday 22 December 2026', 'expiry')
  has(html, 'href="https://thriveablfinal.vercel.app/cat?r=tok123"', 'report link')
  has(html, 'doesn&rsquo;t receive replies', 'no-reply footer')
  has(html, 'ignore this email', 'stranger line')
  has(html, 'Rina &lt;script&gt;', 'name escaped')
  has(html, 'A &lt;b&gt;tentative&lt;/b&gt; pattern', 'tagline escaped')
  lacks(html, 'thriveABL', 'site brand spelling')
  lacks(html, 'career identity', 'no identity-label wording on the site')
  eq(emailSubject(withCode), 'Your career test results and free Life Audit code', 'subject with code')
})

Deno.test('codes never expire (0027): no end date = live, and the email says so', () => {
  eq(isLiveCode('unused', null), true, 'no end date is live')
  eq(isLiveCode('unused', undefined), true, 'missing end date is live')
  eq(isLiveCode('unused', new Date(Date.now() + 60000).toISOString()), true, 'future date is live')
  eq(isLiveCode('unused', new Date(Date.now() - 60000).toISOString()), false, 'past date is not live')
  eq(isLiveCode('redeemed', null), false, 'a used code is not live')
  const forever: DeliveryContext = { ...base, promo: { state: 'new', code: 'CAT-NEVER2', expiresAt: null } }
  const html = buildReportEmailHtml(forever, false)
  has(html, 'CAT-NEVER2', 'code shown')
  has(html, 'it doesn&rsquo;t expire. If you cancel before your session, it works again', 'no-expiry wording')
  lacks(html, 'Bangladesh time', 'no end date printed')
  eq(siteBookingUrl(forever.promo), 'https://thriveablfinal.vercel.app/book?service=life-audit&code=CAT-NEVER2', 'pre-filled link')
})

Deno.test('site email without a code: plain booking link, no code block', () => {
  const html = buildReportEmailHtml({ ...base, promo: { state: 'used' } }, false)
  lacks(html, 'CAT-', 'no code')
  has(html, 'href="https://thriveablfinal.vercel.app/book"', 'plain booking link')
  has(html, 'See booking options', 'button text')
  eq(emailSubject({ ...base, promo: { state: 'used' } }), 'Your career assessment results', 'subject without code')
})

Deno.test('CAT app email unchanged in shape', () => {
  const html = buildReportEmailHtml({ ...base, site: false, promo: undefined }, true)
  has(html, 'Book your free call', 'discovery call kept')
  has(html, 'A PDF copy is attached.', 'pdf line')
  has(html, 'HOLLAND CODE RIA', 'holland code')
})
