// Server side of the Cloudflare Turnstile bot check for the assessment.
// A token is accepted only if Cloudflare confirms it, it was made by our widget's action, and it was
// solved on one of our own hostnames. Anything else, including a failed call, is a refusal.
// Until TURNSTILE_SECRET is set the check is skipped, so the site can ship the widget first.

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
export const TURNSTILE_ACTION = 'assessment'
const DEFAULT_HOSTNAMES = 'www.thriveabl.com,thriveabl.com'

export interface TurnstileConfig {
  secret: string | undefined
  hostnames?: string | undefined
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export async function verifyTurnstile(token: unknown, ip: string, cfg: TurnstileConfig): Promise<boolean> {
  if (!cfg.secret) return true
  if (typeof token !== 'string' || !token || token.length > 2048) return false
  const hosts = (cfg.hostnames || DEFAULT_HOSTNAMES).split(',').map((h) => h.trim()).filter(Boolean)
  if (hosts.length === 0) return false
  const form = new URLSearchParams({ secret: cfg.secret, response: token })
  if (ip && ip !== 'unknown') form.set('remoteip', ip)
  try {
    const res = await (cfg.fetchImpl ?? fetch)(SITEVERIFY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    })
    if (!res.ok) {
      await res.body?.cancel()
      console.error('turnstile: siteverify returned', res.status)
      return false
    }
    const data = await res.json()
    const ok = data?.success === true && data.action === TURNSTILE_ACTION && hosts.includes(data.hostname)
    // error codes, action and hostname only: never the token or the secret
    if (!ok) console.warn('turnstile: refused', JSON.stringify({ errors: data?.['error-codes'], action: data?.action, hostname: data?.hostname }))
    return ok
  } catch (err) {
    console.error('turnstile: siteverify failed', err instanceof Error ? err.name : 'unknown')
    return false
  }
}
