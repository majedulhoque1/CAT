// Web Push sender on WebCrypto only (runs in Supabase Edge / Deno and in Node 20+).
// Implements RFC 8291 (aes128gcm message encryption) and RFC 8292 (VAPID, ES256 JWT).
// No npm web-push: it relies on Node's createECDH, which the Edge runtime does not reliably provide.
//
//   const vapid = await importVapid({ publicKey, privateKey, subject })   // base64url keys
//   const res = await sendPush(vapid, { endpoint, keys: { p256dh, auth } }, JSON.stringify(payload), { ttl, urgency, topic })
//   res = { ok, status, gone }   gone = the push service says the subscription no longer exists (404/410)

const enc = new TextEncoder()
const subtle = globalThis.crypto.subtle

export function b64urlToBytes(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4)
  const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + pad)
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}
export function bytesToB64url(b) {
  let s = ''
  for (const x of new Uint8Array(b)) s += String.fromCharCode(x)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

// ---------- VAPID ----------
export async function generateVapidKeys() {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const jwk = await subtle.exportKey('jwk', kp.privateKey)
  const pub = new Uint8Array(await subtle.exportKey('raw', kp.publicKey))
  return { publicKey: bytesToB64url(pub), privateKey: jwk.d }
}

export async function importVapid({ publicKey, privateKey, subject }) {
  if (!/^(mailto:|https:\/\/)/.test(subject || '')) throw new Error('VAPID subject must be mailto: or https://')
  const pub = b64urlToBytes(publicKey)
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID public key must be 65 bytes, uncompressed')
  if (b64urlToBytes(privateKey).length !== 32) throw new Error('VAPID private key must be 32 bytes')
  const jwk = { kty: 'EC', crv: 'P-256', d: privateKey, x: bytesToB64url(pub.slice(1, 33)), y: bytesToB64url(pub.slice(33, 65)), ext: true }
  const key = await subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  return { key, publicKey, subject }
}

export async function vapidJwt(vapid, endpoint, nowSec) {
  const aud = new URL(endpoint).origin
  const now = nowSec ?? Math.floor(Date.now() / 1000)
  const head = bytesToB64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const body = bytesToB64url(enc.encode(JSON.stringify({ aud, exp: now + 12 * 3600, sub: vapid.subject })))
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapid.key, enc.encode(`${head}.${body}`))
  return `${head}.${body}.${bytesToB64url(sig)}`
}

// ---------- RFC 8291 encryption ----------
async function hkdf(salt, ikm, info, bytes) {
  const k = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8))
}

// Returns the aes128gcm body for one record. `fixed` (salt, ephemeral key pair) is for tests only.
export async function encryptPayload(sub, plaintext, fixed) {
  const uaPublic = b64urlToBytes(sub.keys.p256dh)
  const authSecret = b64urlToBytes(sub.keys.auth)
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error('bad subscription keys')
  const as = fixed?.keyPair ?? await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const asPublic = new Uint8Array(await subtle.exportKey('raw', as.publicKey))
  const uaKey = await subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256))
  const ikm = await hkdf(authSecret, ecdh, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32)
  const salt = fixed?.salt ?? globalThis.crypto.getRandomValues(new Uint8Array(16))
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12)
  const data = typeof plaintext === 'string' ? enc.encode(plaintext) : plaintext
  if (data.length > 3800) throw new Error('push payload too large')
  const key = await subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt'])
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(data, new Uint8Array([2]))))
  const rs = 4096
  const header = concat(salt, new Uint8Array([(rs >>> 24) & 255, (rs >>> 16) & 255, (rs >>> 8) & 255, rs & 255, asPublic.length]), asPublic)
  return concat(header, ct)
}

// ---------- send ----------
export async function sendPush(vapid, sub, payload, opts = {}) {
  const endpoint = String(sub.endpoint || '')
  if (!/^https:\/\//.test(endpoint)) return { ok: false, status: 0, gone: true }
  const body = await encryptPayload(sub, payload)
  const headers = {
    Authorization: `vapid t=${await vapidJwt(vapid, endpoint)}, k=${vapid.publicKey}`,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttl ?? 86400),
    Urgency: opts.urgency ?? 'normal',
  }
  if (opts.topic && /^[A-Za-z0-9_-]{1,32}$/.test(opts.topic)) headers.Topic = opts.topic
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000)
  try {
    const res = await (opts.fetch ?? fetch)(endpoint, { method: 'POST', headers, body, signal: controller.signal })
    await res.text().catch(() => '')
    return { ok: res.status >= 200 && res.status < 300, status: res.status, gone: res.status === 404 || res.status === 410 }
  } catch (_err) {
    return { ok: false, status: 0, gone: false }
  } finally {
    clearTimeout(timer)
  }
}
