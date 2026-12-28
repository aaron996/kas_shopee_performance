import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

// Migration thu gọn bảng không được đổi bất kỳ kết quả nào app đang đọc.
const COMPACT = '20261228090000_kas_compact_tables.sql';
const BEFORE = readdirSync('supabase/migrations').sort().filter(f => f < COMPACT
  && /kas_(pick_history|history|weekly|daily|mtd|monthly|reverse_history|reverse_rpc|reverse_backlog|province|detail)|reverse_pud|reverse_history/.test(f));
const W = ['2026-11-09', '2026-11-22'];
const TABLES = ['pick', 'deli', 'fd', 'reverse'].flatMap(d => [`kas_${d}_history`, `kas_${d}_detail`]);

const row = (d, date, hub, over = {}) => {
  const base = { report_date: date, region: 'HCM', hub_type: 'BC', client_name: 'SPE' };
  const where = d === 'fd' ? { wh_id: '1', deliverywh: hub } : d === 'deli' ? { wh_id: '1', hub } : { hub };
  const counts = d === 'deli' ? { mau_deli: 10, ontime_deli_1st: 8, ontime_deli_odr: 9 }
    : d === 'fd' ? { mau_fd: 10, fd_hoan_thanh: 2 }
    : { mau_pu: 10, ontime_pu_1st: 7, ontime_pu_opr: 8, ...(d === 'reverse' ? { pud: 3, mau_pud: 9 } : {}) };
  return { ...base, ...where, ...counts, ...over };
};
const sample = (d, detail) => {
  const out = [];
  for (const date of ['2026-11-09', '2026-11-10', '2026-11-16']) {
    for (const hub of ['H1', 'H2', null]) {
      const extra = detail ? { province: hub === 'H2' ? null : 'HCM', ...(['deli', 'fd'].includes(d) ? { lane: 'Intra City' } : {}) } : {};
      out.push(row(d, date, hub, extra));
    }
  }
  return out;
};

async function open() {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.jwt() returns jsonb language sql stable as
      'select coalesce(nullif(current_setting(''request.jwt.claims'',true),''''),''{}'')::jsonb';
    create function auth.uid() returns uuid language sql stable as
      'select (auth.jwt()->>''sub'')::uuid';`);
  for (const file of BEFORE) await db.exec(readFileSync(`supabase/migrations/${file}`, 'utf8'));
  await db.query("select set_config('request.jwt.claims', $1, false)",
    [JSON.stringify({ sub: '00000000-0000-4000-8000-000000000001', role: 'authenticated' })]);
  return db;
}
const migrate = db => db.exec(`begin;\n${readFileSync(`supabase/migrations/${COMPACT}`, 'utf8')}\ncommit;`);
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0].r;
const upsert = (db, table, rows) => {
  const [, d, kind] = table.split('_');
  const windowed = kind === 'detail' || d === 'reverse';
  return windowed
    ? one(db, `select public.upsert_${table}($1,$2,$3::jsonb) r`, [...W, JSON.stringify(rows)])
    : one(db, `select public.upsert_${table}($1::jsonb) r`, [JSON.stringify(rows)]);
};
const seed = async db => {
  for (const t of TABLES) await upsert(db, t, sample(t.split('_')[1], t.endsWith('detail')));
};

const stable = value => JSON.stringify(value, (k, v) => k === 'syncedAt' ? undefined : Array.isArray(v) && k === 'rows' ? v.map(r => JSON.stringify(r)).sort() : v);
async function snapshot(db) {
  const out = {};
  const rows = async sql => (await db.query(sql)).rows.map(r => r.r).sort();
  for (const t of TABLES) {
    out[t] = await rows(`select (to_jsonb(x) - 'id' - 'synced_at')::text r from public.${t} x`);
  }
  for (const d of ['pick', 'deli', 'fd']) {
    for (const kind of ['weekly', 'monthly']) out[`${d}_${kind}`] = await rows(`select to_jsonb(x)::text r from public.kas_${d}_${kind} x`);
    out[`${d}_day`] = stable(await one(db, `select public.get_kas_daily_range_compact($1,$2,$3) r`, [d, ...W]));
    out[`${d}_mtd`] = stable(await one(db, `select public.get_kas_mtd_compact($1,$2,$3) r`, [d, '2026-11-01', W[1]]));
  }
  for (const d of ['pick', 'deli', 'fd']) {
    out[`${d}_weekly_rpc`] = stable(await one(db, `select public.get_kas_weekly_compact($1) r`, [d]));
  }
  for (const d of ['pick', 'deli', 'fd', 'reverse']) {
    out[`${d}_summary`] = stable(await one(db, `select public.get_kas_detail_summary($1,$2,$3,null,null,null,true) r`, [d, ...W]));
    for (const grain of ['day', 'week', 'month']) {
      out[`${d}_detail_${grain}`] = stable(await one(db, `select public.get_kas_detail_compact($1,$2,$3,$4) r`, [d, grain, ...W]));
    }
    out[`${d}_options`] = stable(await one(db, `select public.get_kas_detail_options($1) r`, [d]));
  }
  return out;
}

test('compacting a populated database changes no read result', async () => {
  const db = await open();
  try {
    await seed(db);
    const before = await snapshot(db);
    await migrate(db);
    const after = await snapshot(db);
    for (const key of Object.keys(before)) assert.deepEqual(after[key], before[key], key);
  } finally { await db.close(); }
});

test('writes on an empty compacted database match the old tables', async () => {
  const [old, fresh] = [await open(), await open()];
  try {
    await migrate(fresh);
    await seed(old); await seed(fresh);
    const [a, b] = [await snapshot(old), await snapshot(fresh)];
    for (const key of Object.keys(a)) assert.deepEqual(b[key], a[key], key);

    // Chạy lại là no-op; sửa một dòng cập nhật đúng một dòng và bảng tuần.
    for (const t of TABLES) {
      const d = t.split('_')[1];
      const rows = sample(d, t.endsWith('detail'));
      const again = await upsert(fresh, t, rows);
      assert.equal(again.unchanged, rows.length, t);
      const col = d === 'deli' ? 'mau_deli' : d === 'fd' ? 'mau_fd' : 'mau_pu';
      rows[0][col] = 11;
      const changed = await upsert(fresh, t, rows);
      assert.equal(changed.unchanged, rows.length - 1, t);
      await upsert(old, t, rows);
      await assert.rejects(upsert(fresh, t, [rows[0], rows[0]]), /Duplicate key in batch/);
      rows[0][col] = 1.5;
      await assert.rejects(upsert(fresh, t, rows), /whole numbers/);
    }
    const [c, e] = [await snapshot(old), await snapshot(fresh)];
    for (const key of Object.keys(c)) assert.deepEqual(e[key], c[key], `${key} after update`);

    // wh_id của reverse history không nằm trong khoá và không bị null ghi đè.
    const base = sample('reverse', false);
    await upsert(fresh, 'kas_reverse_history', base.map(r => ({ ...r, wh_id: '77' })));
    await upsert(fresh, 'kas_reverse_history', base);
    assert.equal(await one(fresh, `select count(*)::int r from public.kas_reverse_history where wh_id = '77'`), base.length);
    assert.equal(await one(fresh, `select count(*)::int r from public.kas_reverse_history`), base.length);
    assert.equal(await one(fresh, `select count(distinct id)::int r from public.kas_reverse_history`), base.length);

    // Retention gồm cả reverse; bảng tháng không bị tính lại khi cắt lịch sử.
    const monthly = await one(fresh, `select count(*)::int r from public.kas_deli_monthly`);
    await fresh.exec(`update public.kas_deli_history_f set report_date = report_date - 1000;`);
    const pruned = await one(fresh, `select public.prune_kas_history(90) r`);
    assert.ok(pruned.deli > 0);
    assert.ok(await one(fresh, `select count(*)::int r from public.kas_deli_monthly`) >= monthly);
    assert.equal((await one(fresh, `select public.prune_kas_detail(90) r`)).deli >= 0, true);
    assert.equal(await one(fresh, `select has_table_privilege('authenticated', 'public.kas_deli_history', 'select') r`), false);
    assert.equal(await one(fresh, `select has_table_privilege('anon', 'public.kas_dim', 'select') r`), false);
  } finally { await old.close(); await fresh.close(); }
});
