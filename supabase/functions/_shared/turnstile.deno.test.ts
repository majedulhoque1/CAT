import { verifyTurnstile } from './turnstile.ts'

function eq(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${expected}, got ${actual}`)
}
const good = { success: true, action: 'assessment', hostname: 'www.thriveabl.com' }
let sent: URLSearchParams | null = null
const reply = (body: unknown, status = 200): typeof fetch => ((_u: unknown, init?: RequestInit) => {
  sent = init?.body as URLSearchParams
  return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }))
}) as typeof fetch
const run = (token: unknown, body: unknown, status = 200, ip = '203.0.113.9') =>
  verifyTurnstile(token, ip, { secret: 's', fetchImpl: reply(body, status) })

Deno.test('skipped until a secret is set', async () => {
  eq(await verifyTurnstile(undefined, '', { secret: undefined }), true, 'no secret')
})

Deno.test('accepts our action on our hostnames and sends the right fields', async () => {
  eq(await run('tok', good), true, 'www')
  eq(sent!.get('secret'), 's', 'secret')
  eq(sent!.get('response'), 'tok', 'response')
  eq(sent!.get('remoteip'), '203.0.113.9', 'remoteip')
  eq(await run('tok', { ...good, hostname: 'thriveabl.com' }), true, 'apex')
  eq(await run('tok', good, 200, 'unknown'), true, 'no ip')
  eq(sent!.has('remoteip'), false, 'unknown ip is not sent')
})

Deno.test('refuses bad tokens, wrong action or hostname, and failed calls', async () => {
  for (const t of [undefined, '', 42, 'x'.repeat(2049)]) eq(await run(t, good), false, 'token')
  eq(await run('tok', { ...good, success: false }), false, 'not success')
  eq(await run('tok', { ...good, success: 'true' }), false, 'success must be boolean')
  eq(await run('tok', { ...good, action: 'login' }), false, 'action')
  eq(await run('tok', { ...good, hostname: 'localhost' }), false, 'hostname')
  eq(await run('tok', { ...good, hostname: 'evil.example' }), false, 'hostname')
  eq(await run('tok', good, 500), false, 'http 500')
  eq(await run('tok', 'not json'), false, 'bad json')
  const boom = (() => Promise.reject(new TypeError('network'))) as unknown as typeof fetch
  eq(await verifyTurnstile('tok', '', { secret: 's', fetchImpl: boom }), false, 'network')
})
