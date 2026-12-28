-- Thu gọn 8 bảng lịch sử và chi tiết để database nằm trong hạn mức 500 MB.
-- Text lặp (vùng, kho, hub, loại hub, client, tỉnh, lane) lưu một lần trong kas_dim; mỗi bảng số liệu (*_f) chỉ giữ
-- ngày, dim_id, số đếm kiểu int và một index khoá. View mang tên bảng cũ nên RPC đọc, API và Apps Script không đổi.
-- Chạy được cả khi bảng cũ rỗng (project mới) lẫn đã có dữ liệu (chuyển tại chỗ, bảng weekly/monthly giữ nguyên).
-- Migration chạy trong một transaction.

create table public.kas_dim (
  id integer generated always as identity primary key,
  key text not null unique,
  region text, wh_id text, hub text, hub_type text, client_name text, province text, lane text
);
alter table public.kas_dim enable row level security;
revoke all on public.kas_dim from public, anon, authenticated;
grant select on public.kas_dim to service_role;

-- Khoá tự nhiên của một tổ hợp. FD dùng deliverywh thay cho hub.
create function public.kas_dim_key(j jsonb) returns text language sql immutable set search_path = '' as $$
  select jsonb_build_array(j->>'region', j->>'wh_id', coalesce(j->>'hub', j->>'deliverywh'), j->>'hub_type',
    j->>'client_name', j->>'province', j->>'lane')::text
$$;

-- Ghi các dòng của một bảng nguồn (tạm hoặc bảng cũ) vào bảng thu gọn. keep_wh_id: wh_id không thuộc khoá
-- (reverse history), giữ ở bảng số liệu và không bị ghi đè bằng null.
create function public.kas_compact_write(target text, source text, measures text[], keep_wh_id boolean default false,
  source_schema text default 'pg_temp', keep_synced boolean default false)
returns table (inserted integer, updated integer) language plpgsql security definer set search_path = '' as $$
declare
  j text := case when keep_wh_id then 'to_jsonb(i) - ''wh_id''' else 'to_jsonb(i)' end;
  m text; vals text; sets text; old_t text; new_t text; bad boolean;
begin
  select string_agg(format('%I', c), ', '), string_agg(format('i.%I::integer', c), ', '),
         string_agg(format('%I = excluded.%I', c, c), ', '),
         string_agg(format('t.%I', c), ', '), string_agg(format('excluded.%I', c), ', ')
    into m, vals, sets, old_t, new_t from unnest(measures) c;
  execute format('select exists (select 1 from %I.%I i where %s)', source_schema, source,
    (select string_agg(format('i.%I <> trunc(i.%I)', c, c), ' or ') from unnest(measures) c)) into bad;
  if bad then raise exception 'Counts must be whole numbers'; end if;
  if keep_wh_id then
    m := m || ', wh_id'; vals := vals || ', i.wh_id';
    sets := sets || ', wh_id = coalesce(excluded.wh_id, t.wh_id)';
    old_t := old_t || ', t.wh_id'; new_t := new_t || ', coalesce(excluded.wh_id, t.wh_id)';
  end if;
  if keep_synced then m := m || ', synced_at'; vals := vals || ', i.synced_at'; end if;
  execute format($q$
    insert into public.kas_dim (key, region, wh_id, hub, hub_type, client_name, province, lane)
    select distinct on (k) k, s.j->>'region', s.j->>'wh_id', coalesce(s.j->>'hub', s.j->>'deliverywh'),
      s.j->>'hub_type', s.j->>'client_name', s.j->>'province', s.j->>'lane'
    from (select %s as j from %I.%I i) s, lateral (select public.kas_dim_key(s.j) k) x
    on conflict (key) do nothing$q$, j, source_schema, source);
  return query execute format($q$
    with up as (
      insert into public.%I as t (report_date, dim_id, %s)
      select i.report_date, d.id, %s
      from %I.%I i join public.kas_dim d on d.key = public.kas_dim_key(%s)
      on conflict (report_date, dim_id) do update set %s, synced_at = now()
      where (%s) is distinct from (%s)
      returning (xmax = 0) as is_new)
    select (count(*) filter (where is_new))::integer, (count(*) filter (where not is_new))::integer from up$q$,
    target, m, vals, source_schema, source, j, sets, old_t, new_t);
end $$;
revoke all on function public.kas_dim_key(jsonb),
  public.kas_compact_write(text, text, text[], boolean, text, boolean) from public, anon, authenticated, service_role;

-- Tạo bảng thu gọn, chép dữ liệu đang có, thay bảng cũ bằng view cùng tên và cùng cột.
do $$
declare
  spec record; cols text; measure_cols text; wh boolean;
begin
  for spec in select * from (values
    ('kas_pick_history', array['mau_pu','ontime_pu_1st','ontime_pu_opr']),
    ('kas_deli_history', array['mau_deli','ontime_deli_1st','ontime_deli_odr']),
    ('kas_fd_history', array['mau_fd','fd_hoan_thanh']),
    ('kas_reverse_history', array['mau_pu','ontime_pu_1st','ontime_pu_opr','pud','mau_pud']),
    ('kas_pick_detail', array['mau_pu','ontime_pu_1st','ontime_pu_opr']),
    ('kas_deli_detail', array['mau_deli','ontime_deli_1st','ontime_deli_odr']),
    ('kas_fd_detail', array['mau_fd','fd_hoan_thanh']),
    ('kas_reverse_detail', array['mau_pu','ontime_pu_1st','ontime_pu_opr','pud','mau_pud'])
  ) v(name, measures) loop
    wh := spec.name = 'kas_reverse_history';
    select string_agg(format('%I integer', c), ', ') into measure_cols from unnest(spec.measures) c;
    execute format('create table public.%I (report_date date not null, dim_id integer not null references public.kas_dim,
      %s, synced_at timestamptz not null default now()%s, constraint %I primary key (report_date, dim_id))',
      spec.name || '_f', measure_cols, case when wh then ', wh_id text' else '' end, spec.name || '_f_key');
    execute format('alter table public.%I enable row level security', spec.name || '_f');
    execute format('revoke all on public.%I from public, anon, authenticated', spec.name || '_f');
    execute format('grant select, insert, update, delete on public.%I to service_role', spec.name || '_f');

    perform public.kas_compact_write(spec.name || '_f', spec.name, spec.measures, wh, 'public', true);

    -- Cột của view theo đúng thứ tự bảng cũ. id suy ra từ (ngày, dim_id), chỉ để phân trang.
    select string_agg(case
        when a.attname = 'id' then '((f.report_date - date ''2000-01-01'')::bigint * 10000000 + f.dim_id) as id'
        when a.attname = 'week_start' then '(f.report_date - (extract(isodow from f.report_date)::int - 1)) as week_start'
        when a.attname in ('report_date', 'synced_at') or (wh and a.attname = 'wh_id') then format('f.%I', a.attname)
        when a.attname = any(spec.measures) then format('f.%I::numeric as %I', a.attname, a.attname)
        when a.attname = 'deliverywh' then 'd.hub as deliverywh'
        else format('d.%I', a.attname) end, ', ' order by a.attnum)
      into cols from pg_catalog.pg_attribute a
      where a.attrelid = format('public.%I', spec.name)::regclass and a.attnum > 0 and not a.attisdropped;
    execute format('drop table public.%I', spec.name);
    -- left join trên khoá chính: planner bỏ được join khi chỉ cần ngày (max/min report_date dùng index).
    execute format('create view public.%I with (security_invoker = true) as select %s
      from public.%I f left join public.kas_dim d on d.id = f.dim_id', spec.name, cols, spec.name || '_f');
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', spec.name);
    execute format('grant select on public.%I to service_role', spec.name);
  end loop;
end $$;

-- Trigger tổng hợp tuần/tháng chuyển sang bảng thu gọn (view không có transition table).
create or replace function public.kas_weekly_truncate_trg()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  execute format('truncate table public.%I', replace(tg_table_name, '_history_f', '_weekly'));
  return null;
end $$;

create or replace function public.kas_pick_weekly_trg()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.refresh_kas_pick_weekly(array(
    select distinct report_date - (extract(isodow from report_date)::int - 1) from changed));
  return null;
end $$;
create trigger kas_pick_weekly_ins after insert on public.kas_pick_history_f
  referencing new table as changed for each statement execute function public.kas_pick_weekly_trg();
create trigger kas_pick_weekly_upd after update on public.kas_pick_history_f
  referencing new table as changed for each statement execute function public.kas_pick_weekly_trg();
create trigger kas_pick_weekly_del after delete on public.kas_pick_history_f
  referencing old table as changed for each statement execute function public.kas_pick_weekly_trg();
create trigger kas_pick_weekly_trunc after truncate on public.kas_pick_history_f
  for each statement execute function public.kas_weekly_truncate_trg();
create trigger kas_pick_monthly_ins after insert on public.kas_pick_history_f
  referencing new table as changed for each statement execute function public.kas_pick_monthly_trg();
create trigger kas_pick_monthly_upd after update on public.kas_pick_history_f
  referencing new table as changed for each statement execute function public.kas_pick_monthly_trg();

create or replace function public.kas_deli_weekly_trg()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.refresh_kas_deli_weekly(array(
    select distinct report_date - (extract(isodow from report_date)::int - 1) from changed));
  return null;
end $$;
create trigger kas_deli_weekly_ins after insert on public.kas_deli_history_f
  referencing new table as changed for each statement execute function public.kas_deli_weekly_trg();
create trigger kas_deli_weekly_upd after update on public.kas_deli_history_f
  referencing new table as changed for each statement execute function public.kas_deli_weekly_trg();
create trigger kas_deli_weekly_del after delete on public.kas_deli_history_f
  referencing old table as changed for each statement execute function public.kas_deli_weekly_trg();
create trigger kas_deli_weekly_trunc after truncate on public.kas_deli_history_f
  for each statement execute function public.kas_weekly_truncate_trg();
create trigger kas_deli_monthly_ins after insert on public.kas_deli_history_f
  referencing new table as changed for each statement execute function public.kas_deli_monthly_trg();
create trigger kas_deli_monthly_upd after update on public.kas_deli_history_f
  referencing new table as changed for each statement execute function public.kas_deli_monthly_trg();

create or replace function public.kas_fd_weekly_trg()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.refresh_kas_fd_weekly(array(
    select distinct report_date - (extract(isodow from report_date)::int - 1) from changed));
  return null;
end $$;
create trigger kas_fd_weekly_ins after insert on public.kas_fd_history_f
  referencing new table as changed for each statement execute function public.kas_fd_weekly_trg();
create trigger kas_fd_weekly_upd after update on public.kas_fd_history_f
  referencing new table as changed for each statement execute function public.kas_fd_weekly_trg();
create trigger kas_fd_weekly_del after delete on public.kas_fd_history_f
  referencing old table as changed for each statement execute function public.kas_fd_weekly_trg();
create trigger kas_fd_weekly_trunc after truncate on public.kas_fd_history_f
  for each statement execute function public.kas_weekly_truncate_trg();
create trigger kas_fd_monthly_ins after insert on public.kas_fd_history_f
  referencing new table as changed for each statement execute function public.kas_fd_monthly_trg();
create trigger kas_fd_monthly_upd after update on public.kas_fd_history_f
  referencing new table as changed for each statement execute function public.kas_fd_monthly_trg();

-- RPC ghi: giữ nguyên tên, tham số, kiểm tra và dạng kết quả; chỉ thay phần insert.
create or replace function public.upsert_kas_pick_history(rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '2min' as $$
declare
  total_n integer; distinct_n integer; inserted_n integer; updated_n integer;
begin
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) = 0 then
    raise exception 'A nonempty row array is required';
  end if;
  total_n := jsonb_array_length(rows);
  if total_n > 20000 then
    raise exception 'Batch too large: % rows (max 20000)', total_n;
  end if;
  create temporary table pick_history_incoming on commit drop as
  select r.report_date, r.region, r.hub, r.hub_type, r.client_name, r.mau_pu, r.ontime_pu_1st, r.ontime_pu_opr
  from jsonb_populate_recordset(null::public.kas_pick_history, rows) r;
  if exists (select 1 from pg_temp.pick_history_incoming where report_date is null) then
    raise exception 'Row without report_date';
  end if;
  -- Hai dòng cùng khoá trong một lô là lỗi nguồn, không để ON CONFLICT gộp ngầm.
  select count(*) into distinct_n from (
    select 1 from pg_temp.pick_history_incoming
    group by report_date, region, hub, hub_type, client_name) k;
  if distinct_n <> total_n then
    raise exception 'Duplicate key in batch: % rows, % distinct keys', total_n, distinct_n;
  end if;
  select w.inserted, w.updated into inserted_n, updated_n
  from public.kas_compact_write('kas_pick_history_f', 'pick_history_incoming', array['mau_pu','ontime_pu_1st','ontime_pu_opr']) w;
  drop table pg_temp.pick_history_incoming;
  return jsonb_build_object('rows', total_n, 'inserted', inserted_n, 'updated', updated_n,
    'unchanged', total_n - inserted_n - updated_n);
end $$;

create or replace function public.upsert_kas_deli_history(rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '2min' as $$
declare
  total_n integer; distinct_n integer; inserted_n integer; updated_n integer;
begin
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) = 0 then
    raise exception 'A nonempty row array is required';
  end if;
  total_n := jsonb_array_length(rows);
  if total_n > 20000 then
    raise exception 'Batch too large: % rows (max 20000)', total_n;
  end if;
  create temporary table deli_history_incoming on commit drop as
  select r.report_date, r.region, r.wh_id, r.hub, r.hub_type, r.client_name,
    r.mau_deli, r.ontime_deli_1st, r.ontime_deli_odr
  from jsonb_populate_recordset(null::public.kas_deli_history, rows) r;
  if exists (select 1 from pg_temp.deli_history_incoming where report_date is null) then
    raise exception 'Row without report_date';
  end if;
  select count(*) into distinct_n from (
    select 1 from pg_temp.deli_history_incoming
    group by report_date, region, wh_id, hub, hub_type, client_name) k;
  if distinct_n <> total_n then
    raise exception 'Duplicate key in batch: % rows, % distinct keys', total_n, distinct_n;
  end if;
  select w.inserted, w.updated into inserted_n, updated_n
  from public.kas_compact_write('kas_deli_history_f', 'deli_history_incoming', array['mau_deli','ontime_deli_1st','ontime_deli_odr']) w;
  drop table pg_temp.deli_history_incoming;
  return jsonb_build_object('rows', total_n, 'inserted', inserted_n, 'updated', updated_n,
    'unchanged', total_n - inserted_n - updated_n);
end $$;

create or replace function public.upsert_kas_fd_history(rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '2min' as $$
declare
  total_n integer; distinct_n integer; inserted_n integer; updated_n integer;
begin
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) = 0 then
    raise exception 'A nonempty row array is required';
  end if;
  total_n := jsonb_array_length(rows);
  if total_n > 20000 then
    raise exception 'Batch too large: % rows (max 20000)', total_n;
  end if;
  create temporary table fd_history_incoming on commit drop as
  select r.report_date, r.region, r.wh_id, r.deliverywh, r.hub_type, r.client_name,
    r.mau_fd, r.fd_hoan_thanh
  from jsonb_populate_recordset(null::public.kas_fd_history, rows) r;
  if exists (select 1 from pg_temp.fd_history_incoming where report_date is null) then
    raise exception 'Row without report_date';
  end if;
  select count(*) into distinct_n from (
    select 1 from pg_temp.fd_history_incoming
    group by report_date, region, wh_id, deliverywh, hub_type, client_name) k;
  if distinct_n <> total_n then
    raise exception 'Duplicate key in batch: % rows, % distinct keys', total_n, distinct_n;
  end if;
  select w.inserted, w.updated into inserted_n, updated_n
  from public.kas_compact_write('kas_fd_history_f', 'fd_history_incoming', array['mau_fd','fd_hoan_thanh']) w;
  drop table pg_temp.fd_history_incoming;
  return jsonb_build_object('rows', total_n, 'inserted', inserted_n, 'updated', updated_n,
    'unchanged', total_n - inserted_n - updated_n);
end $$;

create or replace function public.upsert_kas_reverse_history(date_from date, date_to date, rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '2min' as $$
declare
  total_n integer; distinct_n integer; written_n integer;
begin
  if date_from is null or date_to is null or date_from > date_to then
    raise exception 'Invalid window % .. %', date_from, date_to;
  end if;
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) = 0 then
    raise exception 'A nonempty row array is required';
  end if;
  total_n := jsonb_array_length(rows);
  if total_n > 20000 then
    raise exception 'Batch too large: % rows (max 20000)', total_n;
  end if;
  -- Do not allow an old writer to erase PUD samples already supplied.
  if exists (select 1 from jsonb_array_elements(rows) item where not (item ? 'mau_pud'))
      and exists (select 1 from public.kas_reverse_history
        where report_date between date_from and date_to and mau_pud is not null) then
    raise exception 'Missing mau_pud: update reverse-history-sync.gs before syncing';
  end if;
  create temporary table reverse_history_incoming on commit drop as
  select r.report_date, r.region, r.hub, r.hub_type, r.client_name,
    r.mau_pu, r.ontime_pu_1st, r.ontime_pu_opr, r.pud, r.mau_pud, r.wh_id
  from jsonb_populate_recordset(null::public.kas_reverse_history, rows) r;
  if exists (select 1 from pg_temp.reverse_history_incoming where report_date is null) then
    raise exception 'Row without report_date';
  end if;
  if exists (select 1 from pg_temp.reverse_history_incoming where report_date < date_from or report_date > date_to) then
    raise exception 'Row outside window % .. %', date_from, date_to;
  end if;
  if exists (select 1 from pg_temp.reverse_history_incoming
      where mau_pud < 0 or pud < 0 or pud > mau_pud
        or mau_pud::text in ('NaN', 'Infinity', '-Infinity')
        or pud::text in ('NaN', 'Infinity', '-Infinity')) then
    raise exception 'Invalid PUD counts: require 0 <= pud <= mau_pud';
  end if;
  select count(*) into distinct_n from (select 1 from pg_temp.reverse_history_incoming
    group by report_date, region, hub, hub_type, client_name) k;
  if distinct_n <> total_n then
    raise exception 'Duplicate key in batch: % rows, % distinct keys', total_n, distinct_n;
  end if;
  select w.inserted + w.updated into written_n
  from public.kas_compact_write('kas_reverse_history_f', 'reverse_history_incoming', array['mau_pu','ontime_pu_1st','ontime_pu_opr','pud','mau_pud'], true) w;
  drop table pg_temp.reverse_history_incoming;
  return jsonb_build_object('rows', total_n, 'written', written_n, 'unchanged', total_n - written_n, 'deleted', 0);
end $$;

create or replace function public.upsert_kas_pick_detail(date_from date, date_to date, rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '2min' as $$
declare total_n integer; distinct_n integer; written_n integer;
begin
  if date_from is null or date_to is null or date_from > date_to then
    raise exception 'Invalid window % .. %', date_from, date_to;
  end if;
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) = 0 then
    raise exception 'A nonempty row array is required';
  end if;
  total_n := jsonb_array_length(rows);
  if total_n > 20000 then raise exception 'Batch too large: % rows (max 20000)', total_n; end if;
  create temporary table pick_detail_incoming on commit drop as
  select r.report_date, r.region, r.hub, r.hub_type, r.client_name, r.province,
    r.mau_pu, r.ontime_pu_1st, r.ontime_pu_opr
  from jsonb_populate_recordset(null::public.kas_pick_detail, rows) r;
  if exists (select 1 from pg_temp.pick_detail_incoming where report_date is null) then
    raise exception 'Row without report_date';
  end if;
  if exists (select 1 from pg_temp.pick_detail_incoming where report_date < date_from or report_date > date_to) then
    raise exception 'Row outside window % .. %', date_from, date_to;
  end if;
  if exists (select 1 from pg_temp.pick_detail_incoming where mau_pu < 0 or ontime_pu_1st < 0 or ontime_pu_opr < 0) then
    raise exception 'Negative counts are not allowed';
  end if;
  select count(*) into distinct_n from (select 1 from pg_temp.pick_detail_incoming
    group by report_date, region, hub, hub_type, client_name, province) k;
  if distinct_n <> total_n then
    raise exception 'Duplicate key in batch: % rows, % distinct keys', total_n, distinct_n;
  end if;
  select w.inserted + w.updated into written_n
  from public.kas_compact_write('kas_pick_detail_f', 'pick_detail_incoming', array['mau_pu','ontime_pu_1st','ontime_pu_opr']) w;
  drop table pg_temp.pick_detail_incoming;
  return jsonb_build_object('rows', total_n, 'written', written_n, 'unchanged', total_n - written_n);
end $$;

create or replace function public.upsert_kas_deli_detail(date_from date, date_to date, rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '2min' as $$
declare total_n integer; distinct_n integer; written_n integer;
begin
  if date_from is null or date_to is null or date_from > date_to then
    raise exception 'Invalid window % .. %', date_from, date_to;
  end if;
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) = 0 then
    raise exception 'A nonempty row array is required';
  end if;
  total_n := jsonb_array_length(rows);
  if total_n > 20000 then raise exception 'Batch too large: % rows (max 20000)', total_n; end if;
  create temporary table deli_detail_incoming on commit drop as
  select r.report_date, r.region, r.wh_id, r.hub, r.hub_type, r.client_name, r.province, r.lane,
    r.mau_deli, r.ontime_deli_1st, r.ontime_deli_odr
  from jsonb_populate_recordset(null::public.kas_deli_detail, rows) r;
  if exists (select 1 from pg_temp.deli_detail_incoming where report_date is null) then
    raise exception 'Row without report_date';
  end if;
  if exists (select 1 from pg_temp.deli_detail_incoming where report_date < date_from or report_date > date_to) then
    raise exception 'Row outside window % .. %', date_from, date_to;
  end if;
  if exists (select 1 from pg_temp.deli_detail_incoming where mau_deli < 0 or ontime_deli_1st < 0 or ontime_deli_odr < 0) then
    raise exception 'Negative counts are not allowed';
  end if;
  select count(*) into distinct_n from (select 1 from pg_temp.deli_detail_incoming
    group by report_date, region, wh_id, hub, hub_type, client_name, province, lane) k;
  if distinct_n <> total_n then
    raise exception 'Duplicate key in batch: % rows, % distinct keys', total_n, distinct_n;
  end if;
  select w.inserted + w.updated into written_n
  from public.kas_compact_write('kas_deli_detail_f', 'deli_detail_incoming', array['mau_deli','ontime_deli_1st','ontime_deli_odr']) w;
  drop table pg_temp.deli_detail_incoming;
  return jsonb_build_object('rows', total_n, 'written', written_n, 'unchanged', total_n - written_n);
end $$;

create or replace function public.upsert_kas_fd_detail(date_from date, date_to date, rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '2min' as $$
declare total_n integer; distinct_n integer; written_n integer;
begin
  if date_from is null or date_to is null or date_from > date_to then
    raise exception 'Invalid window % .. %', date_from, date_to;
  end if;
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) = 0 then
    raise exception 'A nonempty row array is required';
  end if;
  total_n := jsonb_array_length(rows);
  if total_n > 20000 then raise exception 'Batch too large: % rows (max 20000)', total_n; end if;
  create temporary table fd_detail_incoming on commit drop as
  select r.report_date, r.region, r.wh_id, r.deliverywh, r.hub_type, r.client_name, r.province, r.lane,
    r.mau_fd, r.fd_hoan_thanh
  from jsonb_populate_recordset(null::public.kas_fd_detail, rows) r;
  if exists (select 1 from pg_temp.fd_detail_incoming where report_date is null) then
    raise exception 'Row without report_date';
  end if;
  if exists (select 1 from pg_temp.fd_detail_incoming where report_date < date_from or report_date > date_to) then
    raise exception 'Row outside window % .. %', date_from, date_to;
  end if;
  if exists (select 1 from pg_temp.fd_detail_incoming where mau_fd < 0 or fd_hoan_thanh < 0) then
    raise exception 'Negative counts are not allowed';
  end if;
  select count(*) into distinct_n from (select 1 from pg_temp.fd_detail_incoming
    group by report_date, region, wh_id, deliverywh, hub_type, client_name, province, lane) k;
  if distinct_n <> total_n then
    raise exception 'Duplicate key in batch: % rows, % distinct keys', total_n, distinct_n;
  end if;
  select w.inserted + w.updated into written_n
  from public.kas_compact_write('kas_fd_detail_f', 'fd_detail_incoming', array['mau_fd','fd_hoan_thanh']) w;
  drop table pg_temp.fd_detail_incoming;
  return jsonb_build_object('rows', total_n, 'written', written_n, 'unchanged', total_n - written_n);
end $$;

create or replace function public.upsert_kas_reverse_detail(date_from date, date_to date, rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '2min' as $$
declare total_n integer; distinct_n integer; written_n integer;
begin
  if date_from is null or date_to is null or date_from > date_to then
    raise exception 'Invalid window % .. %', date_from, date_to;
  end if;
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) = 0 then
    raise exception 'A nonempty row array is required';
  end if;
  total_n := jsonb_array_length(rows);
  if total_n > 20000 then raise exception 'Batch too large: % rows (max 20000)', total_n; end if;
  create temporary table reverse_detail_incoming on commit drop as
  select r.report_date, r.region, r.hub, r.hub_type, r.client_name, r.province,
    r.mau_pu, r.ontime_pu_1st, r.ontime_pu_opr, r.pud, r.mau_pud
  from jsonb_populate_recordset(null::public.kas_reverse_detail, rows) r;
  if exists (select 1 from pg_temp.reverse_detail_incoming where report_date is null) then
    raise exception 'Row without report_date';
  end if;
  if exists (select 1 from pg_temp.reverse_detail_incoming where report_date < date_from or report_date > date_to) then
    raise exception 'Row outside window % .. %', date_from, date_to;
  end if;
  -- Cùng ràng buộc PUD với upsert_kas_reverse_history.
  if exists (select 1 from pg_temp.reverse_detail_incoming
      where mau_pu < 0 or ontime_pu_1st < 0 or ontime_pu_opr < 0 or mau_pud < 0 or pud < 0 or pud > mau_pud
        or mau_pud::text in ('NaN', 'Infinity', '-Infinity') or pud::text in ('NaN', 'Infinity', '-Infinity')) then
    raise exception 'Invalid counts: require 0 <= pud <= mau_pud and no negatives';
  end if;
  select count(*) into distinct_n from (select 1 from pg_temp.reverse_detail_incoming
    group by report_date, region, hub, hub_type, client_name, province) k;
  if distinct_n <> total_n then
    raise exception 'Duplicate key in batch: % rows, % distinct keys', total_n, distinct_n;
  end if;
  select w.inserted + w.updated into written_n
  from public.kas_compact_write('kas_reverse_detail_f', 'reverse_detail_incoming', array['mau_pu','ontime_pu_1st','ontime_pu_opr','pud','mau_pud']) w;
  drop table pg_temp.reverse_detail_incoming;
  return jsonb_build_object('rows', total_n, 'written', written_n, 'unchanged', total_n - written_n);
end $$;

create or replace function public.prune_kas_detail(keep_days integer default 90)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '5min' as $$
declare cutoff date; a bigint; b bigint; c bigint; d bigint;
begin
  if keep_days is null or keep_days < 70 then raise exception 'keep_days must be at least 70'; end if;
  cutoff := (now() at time zone 'Asia/Ho_Chi_Minh')::date - keep_days;
  delete from public.kas_pick_detail_f where report_date < cutoff; get diagnostics a = row_count;
  delete from public.kas_deli_detail_f where report_date < cutoff; get diagnostics b = row_count;
  delete from public.kas_fd_detail_f where report_date < cutoff; get diagnostics c = row_count;
  delete from public.kas_reverse_detail_f where report_date < cutoff; get diagnostics d = row_count;
  return jsonb_build_object('cutoff', cutoff, 'pick', a, 'deli', b, 'fd', c, 'reverse', d);
end $$;

-- Reverse history giờ cũng giữ 90 ngày như ba bảng còn lại.
create or replace function public.prune_kas_history(keep_days integer default 90)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '5min' as $$
declare
  cutoff date; pick_n bigint; deli_n bigint; fd_n bigint; reverse_n bigint;
begin
  if keep_days is null or keep_days < 70 then
    raise exception 'keep_days must be at least 70';
  end if;
  cutoff := (now() at time zone 'Asia/Ho_Chi_Minh')::date - keep_days;
  delete from public.kas_pick_history_f where report_date < cutoff;
  get diagnostics pick_n = row_count;
  delete from public.kas_deli_history_f where report_date < cutoff;
  get diagnostics deli_n = row_count;
  delete from public.kas_fd_history_f where report_date < cutoff;
  get diagnostics fd_n = row_count;
  delete from public.kas_reverse_history_f where report_date < cutoff;
  get diagnostics reverse_n = row_count;
  return jsonb_build_object('cutoff', cutoff, 'pick', pick_n, 'deli', deli_n, 'fd', fd_n, 'reverse', reverse_n);
end $$;

-- Backlog Reverse và log pg_cron trước đây không được dọn. App chỉ cần snapshot mới nhất và một mốc cách 7 ngày.
create or replace function public.prune_kas_ops(backlog_days integer default 14, cron_days integer default 14)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '5min' as $$
declare backlog_n bigint; cron_n bigint := 0;
begin
  if backlog_days is null or backlog_days < 14 or cron_days is null or cron_days < 7 then
    raise exception 'backlog_days must be at least 14 and cron_days at least 7';
  end if;
  delete from public.kas_reverse_backlog
    where snapshot_date < (select max(snapshot_date) from public.kas_reverse_backlog) - backlog_days;
  get diagnostics backlog_n = row_count;
  if to_regclass('cron.job_run_details') is not null then
    execute 'delete from cron.job_run_details where start_time < now() - make_interval(days => $1)' using cron_days;
    get diagnostics cron_n = row_count;
  end if;
  return jsonb_build_object('backlog', backlog_n, 'cron', cron_n);
end $$;
revoke all on function public.prune_kas_ops(integer, integer) from public, anon, authenticated;
grant execute on function public.prune_kas_ops(integer, integer) to service_role;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('prune_kas_ops_daily', '50 20 * * *', 'select public.prune_kas_ops()');
  end if;
end $$;
