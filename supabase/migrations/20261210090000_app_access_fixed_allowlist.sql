-- Access becomes a fixed list: @ghn.vn is no longer implicitly allowed. Every
-- account that may use the app (GHN or not) must be a row in
-- public.app_allowed_emails. Sign-in itself is unchanged (Google / OTP).

alter table public.app_allowed_emails drop constraint if exists app_allowed_emails_email_check;
alter table public.app_allowed_emails add constraint app_allowed_emails_email_check
  check (email = lower(trim(email)) and email like '%_@_%.__%');

-- Reset the list to the approved set (2026-12-10).
delete from public.app_allowed_emails where email not in (
  'vinhlt@ghn.vn', 'luongthevinh996@gmail.com', 'thanhnh@ghn.vn',
  'bachpt@ghn.vn', 'banth@ghn.vn', 'congnq@ghn.vn', 'cuonglm@ghn.vn', 'dangnh@ghn.vn',
  'khoidm@ghn.vn', 'quyenpt1@ghn.vn', 'tannv@ghn.vn', 'thinhlnd@ghn.vn', 'truongnk@ghn.vn'
);
insert into public.app_allowed_emails(email, note) values
  ('vinhlt@ghn.vn', 'Dev'),
  ('luongthevinh996@gmail.com', 'Dev ngoài domain'),
  ('thanhnh@ghn.vn', 'Admin'),
  ('bachpt@ghn.vn', null), ('banth@ghn.vn', null), ('congnq@ghn.vn', null),
  ('cuonglm@ghn.vn', null), ('dangnh@ghn.vn', null), ('khoidm@ghn.vn', null),
  ('quyenpt1@ghn.vn', null), ('tannv@ghn.vn', null), ('thinhlnd@ghn.vn', null),
  ('truongnk@ghn.vn', null)
on conflict (email) do nothing;

create or replace function public.is_email_allowed(p_email text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.app_allowed_emails where email = lower(trim(coalesce(p_email, ''))));
$$;
revoke all on function public.is_email_allowed(text) from public;
grant execute on function public.is_email_allowed(text) to anon, authenticated, service_role;

create or replace function public.dev_add_allowed_email(p_email text, p_note text default null)
returns text language plpgsql security definer set search_path = '' as $$
declare v_email text := lower(trim(coalesce(p_email, '')));
begin
  if auth.uid() is null or not public.is_dev_admin() then
    raise exception 'ALLOWLIST_FORBIDDEN' using errcode = '42501';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$' then raise exception 'ALLOWLIST_EMAIL_INVALID'; end if;
  insert into public.app_allowed_emails(email, note, added_by)
    values (v_email, nullif(trim(coalesce(p_note, '')), ''), auth.uid())
    on conflict (email) do update set note = coalesce(excluded.note, public.app_allowed_emails.note);
  return v_email;
end;
$$;

-- Removing a Dev would lock them out with their role intact; demote first.
create or replace function public.dev_remove_allowed_email(p_email text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_email text := lower(trim(coalesce(p_email, '')));
begin
  if auth.uid() is null or not public.is_dev_admin() then
    raise exception 'ALLOWLIST_FORBIDDEN' using errcode = '42501';
  end if;
  if v_email = lower(coalesce(auth.jwt() ->> 'email', '')) then raise exception 'ALLOWLIST_SELF_REMOVAL'; end if;
  if exists (select 1 from public.app_user_roles where email = v_email and role = 'dev') then
    raise exception 'ALLOWLIST_DEV_PROTECTED';
  end if;
  delete from public.app_allowed_emails where email = v_email;
  if not found then raise exception 'ALLOWLIST_NOT_FOUND'; end if;
end;
$$;
revoke all on function public.dev_add_allowed_email(text, text) from public, anon;
revoke all on function public.dev_remove_allowed_email(text) from public, anon;
grant execute on function public.dev_add_allowed_email(text, text) to authenticated;
grant execute on function public.dev_remove_allowed_email(text) to authenticated;
