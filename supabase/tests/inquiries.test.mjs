// Tests migration 0023 (Contact form → inquiries) on PGlite with Supabase stand-ins.
// Run: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const migration = readFileSync(new URL('../migrations/0023_site_inquiries.sql', here), 'utf8');
const rollback = readFileSync(new URL('../rollback/0023_site_inquiries.down.sql', here), 'utf8');
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const q = async (sql, params) => (await db.query(sql, params)).rows;

const ADMIN = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';

// Stand-ins: auth, roles, the inquiries table from 0004, its policies from 0008, site_email_key from 0021.
await db.exec(`
  create role anon nologin; create role authenticated nologin;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated;
  grant usage on schema public to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  create table public.user_roles (user_id uuid, role text);
  insert into public.user_roles values ('${ADMIN}', 'admin');
  create function public.has_role(u uuid, r text) returns boolean language sql stable security definer set search_path = public as $$ select exists (select 1 from public.user_roles where user_id = u and role = r) $$;
  create table public.inquiries (
    id uuid primary key default gen_random_uuid(), type text not null default 'contact', name text not null, email text, phone text, message text,
    language text not null default 'en', status text not null default 'new', details jsonb not null default '{}'::jsonb, created_at timestamptz not null default now());
  alter table public.inquiries enable row level security;
  grant insert on public.inquiries to anon, authenticated;
  grant select, update, delete on public.inquiries to authenticated;
  create policy inquiries_anon_insert on public.inquiries for insert to anon, authenticated with check (true);
  create policy inquiries_admin_read on public.inquiries for select to authenticated using (public.has_role(auth.uid(), 'admin'));
  create policy inquiries_admin_manage on public.inquiries for update to authenticated using (public.has_role(auth.uid(), 'admin')) with check (public.has_role(auth.uid(), 'admin'));
  create function public.site_email_key(p_email text) returns text language sql immutable set search_path = public as $$
    select case when split_part(e, '@', 2) in ('gmail.com', 'googlemail.com')
      then replace(split_part(split_part(e, '@', 1), '+', 1), '.', '') || '@gmail.com'
      else split_part(split_part(e, '@', 1), '+', 1) || '@' || split_part(e, '@', 2) end
    from (select lower(trim(coalesce(p_email, ''))) as e) x $$;
`);

await db.exec(migration);
ok(true, 'migration applies');
await db.exec(migration);
ok(true, 'migration re-applies (idempotent)');

const as = async (role, uid, sql, params) => {
  await db.exec(`set role ${role}; select set_config('request.jwt.claim.sub', '${uid || ''}', false)`);
  try { return await q(sql, params); } catch (e) { return 'ERR ' + e.message; }
  finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`); }
};
const submit = async (o) => {
  const a = Object.assign({ name: 'Mehnaz', email: 'mehnaz@example.com', phone: null, message: 'Could you give a talk at our school?', topic: 'A general question', who: 'self', consent: true, website: null, source: 'website/contact' }, o);
  const r = await as('anon', null, 'select public.submit_inquiry($1,$2,$3,$4,$5,$6,$7,$8,$9) r', [a.name, a.email, a.phone, a.message, a.topic, a.who, a.consent, a.website, a.source]);
  return typeof r === 'string' ? r : r[0].r;
};
const count = async () => (await q('select count(*)::int n from public.inquiries'))[0].n;

let r = await submit({});
ok(r.status === 'ok', 'valid message accepted', r);
const row = (await q('select * from public.inquiries'))[0];
ok(row.type === 'contact' && row.status === 'new' && row.details.topic === 'A general question' && row.details.who === 'self' && row.details.consent_at && row.details.source === 'website/contact', 'row stored with details', row);

r = await submit({ website: 'http://spam.example', email: 'bot@example.com' });
ok(r.status === 'ok' && await count() === 1, 'honeypot: says ok, stores nothing', r);

ok((await submit({ name: '  ' })).field === 'name', 'empty name refused');
ok((await submit({ email: 'not-an-email' })).field === 'email', 'bad email refused');
ok((await submit({ phone: 'call me <script>' })).field === 'phone', 'bad phone refused');
ok((await submit({ message: 'hi' })).field === 'message', 'too-short message refused');
ok((await submit({ message: 'x'.repeat(4001) })).field === 'message', 'too-long message refused');
ok((await submit({ consent: false })).field === 'consent', 'no consent refused');
ok((await submit({ who: 'hacker' })).status === 'ok' && (await q(`select details->>'who' w from inquiries order by created_at desc limit 1`))[0].w === 'self', 'unknown who stored as self');

// per-email limit: 3 per 24h, folded (Gmail dots and +tags)
await db.exec('delete from public.inquiries');
for (const e of ['sadia.r@gmail.com', 'sadiar+a@gmail.com', 'SADIAR@googlemail.com']) await submit({ email: e });
r = await submit({ email: 's.a.d.i.a.r+zz@gmail.com' });
ok(r.status === 'rate_limited' && await count() === 3, '4th message from the same (folded) email in 24h refused', r);
await db.exec(`update public.inquiries set created_at = now() - interval '25 hours'`);
ok((await submit({ email: 'sadiar@gmail.com' })).status === 'ok', 'allowed again after 24h');

// site-wide limit: 30 per hour
await db.exec('delete from public.inquiries');
await db.exec(`insert into public.inquiries (name, email, message) select 'n', 'p' || g || '@example.com', 'message text' from generate_series(1, 30) g`);
ok((await submit({ email: 'fresh@example.com' })).status === 'rate_limited', '31st message in an hour site-wide refused');
await db.exec('delete from public.inquiries');

// direct access
ok(String(await as('anon', null, `insert into public.inquiries (name, email, message) values ('x','x@example.com','direct insert')`)).startsWith('ERR'), 'anon direct insert refused');
ok(String(await as('authenticated', USER, `insert into public.inquiries (name, email, message) values ('x','x@example.com','direct insert')`)).startsWith('ERR'), 'signed-in direct insert refused');
await submit({});
ok(String(await as('anon', null, 'select * from public.inquiries')).startsWith('ERR'), 'anon read refused');
ok((await as('authenticated', USER, 'select * from public.inquiries')).length === 0, 'non-admin reads zero rows');
ok((await as('authenticated', ADMIN, 'select * from public.inquiries')).length === 1, 'admin reads rows');
ok((await as('authenticated', USER, `update public.inquiries set status = 'closed' returning id`)).length === 0, 'non-admin update changes nothing');
ok((await as('authenticated', ADMIN, `update public.inquiries set status = 'contacted', admin_notes = 'Replied' returning id`)).length === 1, 'admin updates status and notes');
ok(String(await as('authenticated', ADMIN, `update public.inquiries set admin_notes = repeat('x', 4001)`)).startsWith('ERR'), 'notes over 4000 chars refused');
ok((await as('authenticated', USER, 'delete from public.inquiries returning id')).length === 0, 'non-admin delete removes nothing');
ok((await as('authenticated', ADMIN, 'delete from public.inquiries returning id')).length === 1, 'admin deletes (erasure)');
const anonExec = await as('anon', null, `select has_function_privilege('anon', 'public.submit_inquiry(text,text,text,text,text,text,boolean,text,text)', 'execute') e`);
ok(anonExec[0] && anonExec[0].e === true, 'anon may call submit_inquiry');

// rollback
await submit({});
await db.exec(`update public.inquiries set admin_notes = 'keep me'`);
await db.exec(rollback);
const kept = (await q(`select column_name from information_schema.columns where table_name = 'inquiries' and column_name = 'admin_notes'`)).length;
ok(kept === 1, 'rollback keeps admin_notes while a note exists');
ok(!String(await as('anon', null, `insert into public.inquiries (name, email, message) values ('x','x@example.com','direct again')`)).startsWith('ERR'), 'rollback restores direct insert');
ok((await q(`select count(*)::int n from pg_proc where proname = 'submit_inquiry'`))[0].n === 0, 'rollback drops submit_inquiry');
await db.exec(migration);
ok(true, 'migration re-applies after rollback');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
