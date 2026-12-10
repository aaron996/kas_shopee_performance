import { PGlite } from '@electric-sql/pglite';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const migration = name => readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');

test('fixed allowlist: only listed emails (ghn.vn included) are allowed, devs cannot be removed', async () => {
  const db = new PGlite();
  await db.exec(`create role authenticated; create role anon; create role service_role; create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid $$;
create table auth.users(id uuid primary key, email text, last_sign_in_at timestamptz);
create table public.app_user_roles(email text primary key, role text, updated_at timestamptz default now());
create table public.app_user_role_audit(id bigint generated always as identity primary key, email text, previous_role text, new_role text, changed_by uuid, changed_at timestamptz default now());
create function public.is_dev_admin() returns boolean language sql stable security definer set search_path='' as $$ select exists(select 1 from public.app_user_roles where email=auth.jwt()->>'email' and role='dev') $$;
grant usage on schema public, auth to authenticated, anon, service_role;
grant execute on function auth.jwt(), auth.uid() to authenticated, anon;
insert into public.app_user_roles(email,role) values ('vinhlt@ghn.vn','dev'),('luongthevinh996@gmail.com','dev');
`);
  await db.exec(await migration('20261014000000_app_allowed_emails.sql'));
  await db.exec(await migration('20261210090000_app_access_fixed_allowlist.sql'));
  const allowed = async email => (await db.query('select public.is_email_allowed($1) as ok', [email])).rows[0].ok;
  const actor = async (email, id) => {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ email, sub: '00000000-0000-0000-0000-' + id.padStart(12, '0'), role: 'authenticated' })]);
    await db.exec('set role authenticated');
  };

  const list = (await db.query('select email from public.app_allowed_emails order by email')).rows.map(r => r.email);
  assert.equal(list.length, 13);
  assert.ok(!list.includes('khacthienkt@gmail.com') && !list.includes('ntl284@gmail.com'));

  await db.exec('reset role; set role anon');
  assert.equal(await allowed(' Thanhnh@GHN.vn '), true);
  assert.equal(await allowed('luongthevinh996@gmail.com'), true);
  assert.equal(await allowed('anhvt@ghn.vn'), false);
  assert.equal(await allowed('someone@ghn.vn'), false);
  assert.equal(await allowed('khacthienkt@gmail.com'), false);
  assert.equal(await allowed(null), false);

  await actor('vinhlt@ghn.vn', '1');
  assert.equal((await db.query(`select public.dev_add_allowed_email(' AnhVT@ghn.vn ') as e`)).rows[0].e, 'anhvt@ghn.vn');
  assert.equal(await allowed('anhvt@ghn.vn'), true);
  await db.query(`select public.dev_remove_allowed_email('anhvt@ghn.vn')`);
  assert.equal(await allowed('anhvt@ghn.vn'), false);
  await assert.rejects(db.query(`select public.dev_remove_allowed_email('luongthevinh996@gmail.com')`), /ALLOWLIST_DEV_PROTECTED/);
  await assert.rejects(db.query(`select public.dev_remove_allowed_email('vinhlt@ghn.vn')`), /ALLOWLIST_SELF_REMOVAL/);

  await actor('thanhnh@ghn.vn', '2');
  await assert.rejects(db.query(`select public.dev_add_allowed_email('x@ghn.vn')`), /ALLOWLIST_FORBIDDEN/);
  await db.close();
});
