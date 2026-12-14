// Tests webpush.js the way a phone would read it: decrypts the aes128gcm body with the subscriber's
// private key (RFC 8291, written out independently below) and verifies the VAPID JWT signature.
// Run: node supabase/functions/_shared/webpush.test.mjs
import { generateVapidKeys, importVapid, vapidJwt, encryptPayload, sendPush, b64urlToBytes, bytesToB64url } from './webpush.js'

const subtle = globalThis.crypto.subtle
const enc = new TextEncoder(), dec = new TextDecoder()
let pass = 0, fail = 0
const ok = (c, name, extra) => { if (c) { pass++; console.log('PASS', name) } else { fail++; console.log('FAIL', name, extra ?? '') } }
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length } return o }

// A pretend phone: its ECDH key pair and auth secret.
const ua = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
const uaPub = new Uint8Array(await subtle.exportKey('raw', ua.publicKey))
const authSecret = crypto.getRandomValues(new Uint8Array(16))
const sub = { endpoint: 'https://web.push.apple.com/QAbc123', keys: { p256dh: bytesToB64url(uaPub), auth: bytesToB64url(authSecret) } }

async function hkdf(salt, ikm, info, n) {
  const k = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, n * 8))
}
async function phoneDecrypt(body) {
  const salt = body.slice(0, 16)
  const rs = (body[16] << 24) | (body[17] << 16) | (body[18] << 8) | body[19]
  const idlen = body[20]
  const asPub = body.slice(21, 21 + idlen)
  const ct = body.slice(21 + idlen)
  const asKey = await subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: asKey }, ua.privateKey, 256))
  const ikm = await hkdf(authSecret, shared, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32)
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12)
  const key = await subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt'])
  const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ct))
  let end = plain.length - 1
  while (end >= 0 && plain[end] === 0) end--
  return { rs, idlen, delimiter: plain[end], text: dec.decode(plain.slice(0, end)) }
}

const msg = JSON.stringify({ t: 'Rina · Career change', b: 'Hi, I wanted to ask whether the session… ঢাকা ✓', u: '#/inquiries/1', n: 3 })
const body = await encryptPayload(sub, msg)
const d = await phoneDecrypt(body)
ok(d.text === msg, 'phone decrypts the exact payload (incl. Bangla and emoji)', d.text)
ok(d.rs === 4096 && d.idlen === 65 && d.delimiter === 2, 'aes128gcm header: rs 4096, 65-byte key id, last-record delimiter 2', d)
const body2 = await encryptPayload(sub, msg)
ok(bytesToB64url(body) !== bytesToB64url(body2), 'every message uses a fresh salt and key')

let threw = false
try { await encryptPayload(sub, 'x'.repeat(3900)) } catch { threw = true }
ok(threw, 'payload over 3800 bytes refused')
threw = false
try { await encryptPayload({ ...sub, keys: { p256dh: 'abc', auth: sub.keys.auth } }, 'x') } catch { threw = true }
ok(threw, 'bad subscription keys refused')

// VAPID
const keys = await generateVapidKeys()
ok(b64urlToBytes(keys.publicKey).length === 65 && b64urlToBytes(keys.privateKey).length === 32, 'generated VAPID keys have the right sizes')
const vapid = await importVapid({ ...keys, subject: 'mailto:hello@thriveabl.com' })
const jwt = await vapidJwt(vapid, sub.endpoint, 1_800_000_000)
const [h, p, s] = jwt.split('.')
const claims = JSON.parse(dec.decode(b64urlToBytes(p)))
ok(JSON.parse(dec.decode(b64urlToBytes(h))).alg === 'ES256', 'JWT header is ES256')
ok(claims.aud === 'https://web.push.apple.com' && claims.exp === 1_800_000_000 + 43200 && claims.sub === 'mailto:hello@thriveabl.com', 'JWT claims: aud = push origin, exp 12 h, sub', claims)
const pub = await subtle.importKey('raw', b64urlToBytes(keys.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
ok(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64urlToBytes(s), enc.encode(`${h}.${p}`)), 'JWT signature verifies with the public key')
threw = false
try { await importVapid({ ...keys, subject: 'mailto' }) } catch { threw = true }
ok(threw, 'VAPID subject must be mailto: or https://')

// sendPush with a stand-in push service
let seen = null
const fake = (status) => async (url, init) => { seen = { url, init }; return new Response('', { status }) }
let r = await sendPush(vapid, sub, msg, { fetch: fake(201), topic: 'inquiry', urgency: 'high', ttl: 60 })
ok(r.ok && !r.gone && r.status === 201, '201 = delivered', r)
ok(seen.init.headers['Content-Encoding'] === 'aes128gcm' && seen.init.headers.TTL === '60' && seen.init.headers.Urgency === 'high' && seen.init.headers.Topic === 'inquiry', 'headers: encoding, TTL, urgency, topic')
ok(seen.init.headers.Authorization.startsWith('vapid t=') && seen.init.headers.Authorization.endsWith(`, k=${keys.publicKey}`), 'Authorization: vapid t=…, k=public key')
ok((await phoneDecrypt(seen.init.body)).text === msg, 'body sent is decryptable')
r = await sendPush(vapid, sub, msg, { fetch: fake(410) })
ok(!r.ok && r.gone, '410 = subscription gone')
r = await sendPush(vapid, sub, msg, { fetch: fake(404) })
ok(r.gone, '404 = subscription gone')
r = await sendPush(vapid, sub, msg, { fetch: fake(429) })
ok(!r.ok && !r.gone && r.status === 429, '429 = failed, keep subscription')
r = await sendPush(vapid, sub, msg, { fetch: async () => { throw new Error('offline') } })
ok(!r.ok && r.status === 0 && !r.gone, 'network error = status 0, keep subscription')
r = await sendPush(vapid, { ...sub, endpoint: 'http://evil.example' }, msg, { fetch: fake(201) })
ok(!r.ok && r.gone, 'non-https endpoint is never called')
r = await sendPush(vapid, sub, msg, { fetch: fake(201), topic: 'has spaces!' })
ok(!('Topic' in seen.init.headers), 'invalid topic is dropped')

console.log(`\n${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
