import { PGlite } from '@electric-sql/pglite';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const migration = name => readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');

test('access requests: submit is deduped and throttled, Dev approval adds to the allowlist', async () => {
  const db = new PGlite();
  await db.exec(`create role authenticated; create role anon; create role service_role; create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid $$;
create table auth.users(id uuid primary key, email text, last_sign_in_at timestamptz);
create table public.app_user_roles(email text primary key, role text, updated_at timestamptz default now());
create table public.app_user_role_audit(id bigint generated always as identity primary key, email text, previous_role text, new_role text, changed_by uuid, changed_at timestamptz default now());
create function public.is_dev_admin() returns boolean language sql stable security definer set search_path='' as $$ select exists(select 1 from public.app_user_roles where email=auth.jwt()->>'email' and role='dev') $$;
grant usage on schema public, auth to authenticated, anon, service_role;
grant execute on function auth.jwt(), auth.uid() to authenticated, anon, service_role;
insert into public.app_user_roles(email,role) values ('vinhlt@ghn.vn','dev'),('luongthevinh996@gmail.com','dev'),('thanhnh@ghn.vn','admin');
`);
  await db.exec(await migration('20261014000000_app_allowed_emails.sql'));
  await db.exec(await migration('20261210090000_app_access_fixed_allowlist.sql'));
  await db.exec(await migration('20261214090000_app_access_requests.sql'));
  const as = async (role, email = '') => {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify(email ? { email, sub: '00000000-0000-0000-0000-000000000001', role } : {})]);
    await db.exec(`set role ${role}`);
  };
  const submit = async (email, name = null, reason = null) => (await db.query('select public.submit_app_access_request($1,$2,$3) as r', [email, name, reason])).rows[0].r;

  // anon / authenticated users can never submit or read recipients directly
  await as('anon');
  await assert.rejects(submit('new@ghn.vn'), /permission denied/);
  await as('authenticated', 'thanhnh@ghn.vn');
  await assert.rejects(db.query('select public.app_access_request_recipients()'), /permission denied/);

  await as('service_role');
  assert.deepEqual((await db.query('select public.app_access_request_recipients() as r')).rows[0].r, ['luongthevinh996@gmail.com', 'vinhlt@ghn.vn']);
  assert.equal((await submit('thanhnh@ghn.vn')).status, 'already_allowed');
  await assert.rejects(submit('not-an-email'), /ACCESS_REQUEST_EMAIL_INVALID/);

  const first = await submit(' New@GHN.vn ', 'Nguyễn\nVăn A', 'Cần xem báo cáo');
  assert.equal(first.status, 'created');
  assert.equal(first.notify, true);
  await db.query('select public.mark_app_access_request_notified($1)', [first.id]);
  const repeat = await submit('new@ghn.vn');
  assert.deepEqual([repeat.status, repeat.notify, repeat.id], ['repeat', false, first.id]);
  await db.exec(`reset role; update public.app_access_requests set notified_at = now() - interval '2 hours'; set role service_role`);
  assert.equal((await submit('new@ghn.vn')).notify, true);
  await db.exec('reset role');
  const stored = (await db.query('select email, full_name, reason, request_count from public.app_access_requests')).rows;
  await db.exec('set role service_role');
  assert.deepEqual(stored, [{ email: 'new@ghn.vn', full_name: 'Nguyễn Văn A', reason: 'Cần xem báo cáo', request_count: 3 }]);

  // global cap: 30 requests per hour
  for (let i = 0; i < 29; i += 1) assert.equal((await submit(`bulk${i}@example.com`)).status, 'created');
  assert.equal((await submit('overflow@example.com')).status, 'throttled');

  // review is Dev only
  await as('authenticated', 'thanhnh@ghn.vn');
  await assert.rejects(db.query('select public.dev_list_access_requests()'), /ACCESS_REQUEST_FORBIDDEN/);
  await assert.rejects(db.query('select public.dev_resolve_access_request($1, true)', [first.id]), /ACCESS_REQUEST_FORBIDDEN/);

  await as('authenticated', 'vinhlt@ghn.vn');
  const listed = (await db.query('select public.dev_list_access_requests() as l')).rows[0].l;
  assert.equal(listed.length, 30);
  assert.equal(listed.find(x => x.id === first.id).request_count, 3);
  assert.equal((await db.query('select public.dev_resolve_access_request($1, true) as s', [first.id])).rows[0].s, 'approved');
  assert.equal((await db.query(`select public.is_email_allowed('new@ghn.vn') as ok`)).rows[0].ok, true);
  await assert.rejects(db.query('select public.dev_resolve_access_request($1, true)', [first.id]), /ACCESS_REQUEST_RESOLVED/);
  await assert.rejects(db.query('select public.dev_resolve_access_request(99999, true)'), /ACCESS_REQUEST_NOT_FOUND/);

  const bulkId = listed.find(x => x.email === 'bulk0@example.com').id;
  assert.equal((await db.query('select public.dev_resolve_access_request($1, false) as s', [bulkId])).rows[0].s, 'rejected');
  assert.equal((await db.query(`select public.is_email_allowed('bulk0@example.com') as ok`)).rows[0].ok, false);
  // a rejected address is not stuck: it can ask again once the hourly cap has room
  await as('service_role');
  assert.equal((await submit('bulk0@example.com')).status, 'throttled');
  await db.exec(`reset role; update public.app_access_requests set requested_at = now() - interval '2 hours'; set role service_role`);
  assert.equal((await submit('bulk0@example.com')).status, 'created');
  await db.close();
});
