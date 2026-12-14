#!/usr/bin/env node
// One-time setup for admin push alerts (migration 0024 + notify-admin).
// Generates a VAPID key pair and a shared secret, stores them as Edge Function
// secrets and in Vault, and prints ONLY the public key (it goes in js/config.js).
// Refuses to run twice: rotating keys would silently break every phone that
// already turned notifications on.
//   node supabase/scripts/setup-admin-push-secrets.mjs https://site.example
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const { generateVapidKeys } = await import(pathToFileURL(join(root, 'supabase/functions/_shared/webpush.js')).href)

const subject = process.argv[2]
if (!/^(mailto:|https:\/\/)/.test(subject || '')) throw new Error('Pass the VAPID subject (https://… or mailto:…)')

const env = {}
for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const ref = (env.VITE_SUPABASE_URL || '').replace(/^https:\/\/([a-z0-9]+)\..*$/, '$1')
if (!ref || !env.SUPABASE_ACCESS_TOKEN) throw new Error('Missing VITE_SUPABASE_URL or SUPABASE_ACCESS_TOKEN in .env')
const api = `https://api.supabase.com/v1/projects/${ref}`
const headers = { Authorization: `Bearer ${env.SUPABASE_ACCESS_TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }

async function call(path, method, body) {
  const res = await fetch(api + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}

const existing = (await call('/secrets', 'GET')).map((s) => s.name)
const vaultHas = await call('/database/query', 'POST', { query: "select count(*)::int n from vault.secrets where name in ('notify_admin_url','notify_admin_secret')" })
if (existing.includes('VAPID_PUBLIC_KEY') || vaultHas[0].n > 0) {
  console.log('Already set up: refusing to rotate keys. Delete the old secrets first if a rotation is really wanted.')
  process.exit(1)
}

const { publicKey, privateKey } = await generateVapidKeys()
const notifySecret = randomBytes(32).toString('base64url')
const fnUrl = `${env.VITE_SUPABASE_URL.replace(/\/$/, '')}/functions/v1/notify-admin`

await call('/secrets', 'POST', [
  { name: 'VAPID_PUBLIC_KEY', value: publicKey },
  { name: 'VAPID_PRIVATE_KEY', value: privateKey },
  { name: 'VAPID_SUBJECT', value: subject },
  { name: 'NOTIFY_SECRET', value: notifySecret },
])
// Values are base64url / a plain URL: no quotes possible inside.
await call('/database/query', 'POST', {
  query: `select vault.create_secret('${fnUrl}', 'notify_admin_url', 'notify-admin function URL (0024)');
          select vault.create_secret('${notifySecret}', 'notify_admin_secret', 'shared secret for notify-admin (0024)');`,
})

const after = (await call('/secrets', 'GET')).map((s) => s.name).filter((n) => /^(VAPID_|NOTIFY_)/.test(n))
console.log('edge secrets set:', after.sort().join(', '))
console.log('vault secrets set: notify_admin_url, notify_admin_secret')
console.log('VAPID_PUBLIC_KEY (public, for js/config.js):', publicKey)
