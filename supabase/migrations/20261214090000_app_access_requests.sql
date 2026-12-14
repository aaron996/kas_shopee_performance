-- Access requests: someone blocked by the fixed allowlist can ask for access.
-- The request is stored here and a Dev is e-mailed by the server endpoint
-- (/api/access-request). Dev approves/rejects in-app; approval adds the e-mail
-- to public.app_allowed_emails. The table is only reachable through the RPCs
-- below: submit/notify/recipients are service_role only (the endpoint rate
-- limits, the DB enforces it too); review RPCs are Dev only.

create table public.app_access_requests (
  id bigint generated always as identity primary key,
  email text not null check (email = lower(trim(email)) and email like '%_@_%.__%' and length(email) <= 254),
  full_name text check (full_name is null or length(full_name) <= 120),
  reason text check (reason is null or length(reason) <= 500),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  request_count integer not null default 1,
  requested_at timestamptz not null default now(),
  last_requested_at timestamptz not null default now(),
  notified_at timestamptz,
  resolved_by uuid,
  resolved_by_email text,
  resolved_at timestamptz
);
-- One open request per e-mail; repeats bump request_count instead of adding rows.
create unique index app_access_requests_one_pending on public.app_access_requests(email) where status = 'pending';
create index app_access_requests_requested_at on public.app_access_requests(requested_at desc);
alter table public.app_access_requests enable row level security;
revoke all on public.app_access_requests from public, anon, authenticated;

-- Server only. Returns {status, id, notify}:
--   already_allowed  e-mail is on the allowlist, nothing stored, no mail
--   created          new pending request, notify = true
--   repeat           pending request exists; notify only if the last mail was > 1h ago
--   throttled        > 30 new requests in the last hour (global cap, anti-spam)
create function public.submit_app_access_request(p_email text, p_name text default null, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_name text := nullif(trim(regexp_replace(coalesce(p_name, ''), '[[:cntrl:]]+', ' ', 'g')), '');
  v_reason text := nullif(trim(regexp_replace(coalesce(p_reason, ''), '[[:cntrl:]]+', ' ', 'g')), '');
  v_row public.app_access_requests;
begin
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$' or length(v_email) > 254 then
    raise exception 'ACCESS_REQUEST_EMAIL_INVALID';
  end if;
  if public.is_email_allowed(v_email) then
    return jsonb_build_object('status', 'already_allowed', 'id', null, 'notify', false);
  end if;
  v_name := left(v_name, 120);
  v_reason := left(v_reason, 500);

  select * into v_row from public.app_access_requests where email = v_email and status = 'pending' for update;
  if found then
    update public.app_access_requests
      set request_count = request_count + 1, last_requested_at = now(),
          full_name = coalesce(v_name, full_name), reason = coalesce(v_reason, reason)
      where id = v_row.id returning * into v_row;
    return jsonb_build_object('status', 'repeat', 'id', v_row.id,
      'notify', v_row.notified_at is null or v_row.notified_at < now() - interval '1 hour');
  end if;

  if (select count(*) from public.app_access_requests where requested_at > now() - interval '1 hour') >= 30 then
    return jsonb_build_object('status', 'throttled', 'id', null, 'notify', false);
  end if;
  insert into public.app_access_requests(email, full_name, reason) values (v_email, v_name, v_reason) returning * into v_row;
  return jsonb_build_object('status', 'created', 'id', v_row.id, 'notify', true);
end;
$$;

create function public.mark_app_access_request_notified(p_id bigint)
returns void language sql security definer set search_path = '' as $$
  update public.app_access_requests set notified_at = now() where id = p_id and status = 'pending';
$$;

-- Dev e-mails to notify. Roles live in app_user_roles; only allowlisted Devs count.
create function public.app_access_request_recipients()
returns text[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(r.email order by r.email), '{}')
  from public.app_user_roles r
  where r.role = 'dev' and public.is_email_allowed(r.email);
$$;

create function public.dev_list_access_requests()
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_dev_admin() then
    raise exception 'ACCESS_REQUEST_FORBIDDEN' using errcode = '42501';
  end if;
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.status = 'pending' desc, x.last_requested_at desc) from (
    select id, email, full_name, reason, status, request_count, requested_at, last_requested_at,
           notified_at, resolved_by_email, resolved_at
    from public.app_access_requests
    where status = 'pending' or resolved_at > now() - interval '30 days'
    order by status = 'pending' desc, last_requested_at desc limit 100
  ) x), '[]'::jsonb);
end;
$$;

create function public.dev_resolve_access_request(p_id bigint, p_approve boolean)
returns text language plpgsql security definer set search_path = '' as $$
declare v_row public.app_access_requests;
begin
  if auth.uid() is null or not public.is_dev_admin() then
    raise exception 'ACCESS_REQUEST_FORBIDDEN' using errcode = '42501';
  end if;
  select * into v_row from public.app_access_requests where id = p_id for update;
  if not found then raise exception 'ACCESS_REQUEST_NOT_FOUND'; end if;
  if v_row.status <> 'pending' then raise exception 'ACCESS_REQUEST_RESOLVED'; end if;
  if p_approve then
    insert into public.app_allowed_emails(email, note, added_by)
      values (v_row.email, left('Duyệt yêu cầu' || coalesce(': ' || v_row.full_name, ''), 120), auth.uid())
      on conflict (email) do nothing;
  end if;
  update public.app_access_requests
    set status = case when p_approve then 'approved' else 'rejected' end,
        resolved_by = auth.uid(), resolved_by_email = lower(coalesce(auth.jwt() ->> 'email', '')), resolved_at = now()
    where id = p_id;
  return case when p_approve then 'approved' else 'rejected' end;
end;
$$;

revoke all on function public.submit_app_access_request(text, text, text) from public, anon, authenticated;
revoke all on function public.mark_app_access_request_notified(bigint) from public, anon, authenticated;
revoke all on function public.app_access_request_recipients() from public, anon, authenticated;
revoke all on function public.dev_list_access_requests() from public, anon;
revoke all on function public.dev_resolve_access_request(bigint, boolean) from public, anon;
grant execute on function public.submit_app_access_request(text, text, text) to service_role;
grant execute on function public.mark_app_access_request_notified(bigint) to service_role;
grant execute on function public.app_access_request_recipients() to service_role;
grant execute on function public.dev_list_access_requests() to authenticated;
grant execute on function public.dev_resolve_access_request(bigint, boolean) to authenticated;
