import test from 'node:test';
import assert from 'node:assert/strict';
import { issueSnapshotToken, verifySnapshotToken, isSnapshotSecret, SNAPSHOT_TOKEN_TTL_SECONDS } from './token.js';
import { packRows, fetchSnapshotRows, fetchReverseSnapshot, packSnapshotPayload } from './data.js';
import { parseSnapshotParams } from '../../src/utils/snapshotView.js';
import { createSnapshotTokenHandler } from '../../api/snapshot-token.js';
import { createSnapshotPageHandler } from '../../api/snapshot-page.js';
import { createSnapshotSummaryHandler } from '../../api/snapshot-summary.js';
import { embedSnapshotPayload, resolveAppOrigin } from './page.js';
import { ChatError } from '../chat/errors.js';

const SECRET = 'test-secret';
const NOW = Date.UTC(2026, 8, 28, 1, 45);

function createResponse() {
  return {
    headers: {},
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[name] = value; },
    end(body) {
      this.writableEnded = true;
      this.body = body ? JSON.parse(body) : undefined;
    }
  };
}

test('snapshot token verifies until it expires', () => {
  const { token } = issueSnapshotToken(SECRET, NOW);
  assert.equal(verifySnapshotToken(SECRET, token, NOW), true);
  assert.equal(verifySnapshotToken(SECRET, token, NOW + (SNAPSHOT_TOKEN_TTL_SECONDS - 1) * 1000), true);
  assert.equal(verifySnapshotToken(SECRET, token, NOW + SNAPSHOT_TOKEN_TTL_SECONDS * 1000), false);
});

test('snapshot token rejects another secret, a moved expiry and junk', () => {
  const { token } = issueSnapshotToken(SECRET, NOW);
  const [exp, signature] = token.split('.');
  assert.equal(verifySnapshotToken('other-secret', token, NOW), false);
  assert.equal(verifySnapshotToken(SECRET, `${Number(exp) + 3600}.${signature}`, NOW), false);
  assert.equal(verifySnapshotToken(SECRET, `${token}.x`, NOW), false);
  assert.equal(verifySnapshotToken(SECRET, '', NOW), false);
  assert.equal(verifySnapshotToken(SECRET, null, NOW), false);
});

test('bearer secret check is exact', () => {
  assert.equal(isSnapshotSecret(SECRET, `Bearer ${SECRET}`), true);
  assert.equal(isSnapshotSecret(SECRET, `Bearer ${SECRET}x`), false);
  assert.equal(isSnapshotSecret(SECRET, SECRET), false);
  assert.equal(isSnapshotSecret('', 'Bearer '), false);
});

test('packRows keeps every column once and drops id/synced_at', () => {
  const packed = packRows([
    { id: 1, report_date: '2026-09-27', region: 'HCM', mau_pu: 5, synced_at: 'x' },
    { id: 2, report_date: '2026-09-27', region: 'HNO', hub: 'A' }
  ]);
  assert.deepEqual(packed.columns, ['report_date', 'region', 'mau_pu', 'hub']);
  assert.deepEqual(packed.rows, [['2026-09-27', 'HCM', 5, null], ['2026-09-27', 'HNO', null, 'A']]);
});

function fakeSupabase(rows, calls = []) {
  return {
    from(table) {
      const state = { table, filters: {}, head: false };
      const query = {
        select(_columns, options = {}) { state.head = Boolean(options.head); return query; },
        eq(column, value) { state.filters[column] = value; return query; },
        order() { return query; },
        range(from, to) { state.from = from; state.to = to; return query; },
        then(resolve) {
          calls.push({ ...state });
          const scoped = rows.filter(r => Object.entries(state.filters).every(([k, v]) => r[k] === v));
          if (state.head) return resolve({ count: scoped.length, error: null });
          return resolve({ data: scoped.slice(state.from, state.to + 1), error: null });
        }
      };
      return query;
    }
  };
}

test('fetchSnapshotRows pages through every row of the client', async () => {
  const rows = Array.from({ length: 2500 }, (_, i) => ({ id: i, client_name: i % 2 ? 'SPB' : 'SPE' }));
  const calls = [];
  const result = await fetchSnapshotRows(fakeSupabase(rows, calls), { report: 'pick', clientName: 'SPB' });
  assert.equal(result.length, 1250);
  assert.ok(result.every(r => r.client_name === 'SPB'));
  assert.ok(calls.every(c => c.table === 'kas_pick_data' && c.filters.client_name === 'SPB'));
});

test('fetchSnapshotRows reads Ca1 without a client filter', async () => {
  const calls = [];
  const result = await fetchSnapshotRows(fakeSupabase([{ id: 1 }, { id: 2 }], calls), { report: 'ca1', clientName: 'SPB' });
  assert.equal(result.length, 2);
  assert.ok(calls.every(c => c.table === 'kas_ca1_data' && !('client_name' in c.filters)));
});

test('token endpoint needs the bearer secret', () => {
  const handler = createSnapshotTokenHandler({ readSecret: () => SECRET, now: () => NOW });

  const denied = createResponse();
  handler({ method: 'POST', headers: { authorization: 'Bearer nope' } }, denied);
  assert.equal(denied.statusCode, 401);

  const ok = createResponse();
  handler({ method: 'POST', headers: { authorization: `Bearer ${SECRET}` } }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(verifySnapshotToken(SECRET, ok.body.token, NOW), true);
});

test('embedSnapshotPayload adds an inert JSON block inside <head>', () => {
  const html = embedSnapshotPayload('<html><head><title>x</title></head><body></body></html>', { hub: '</script><b>' });
  const match = html.match(/<script type="application\/json" id="snapshot-data">(.*?)<\/script>\n<\/head>/);
  assert.ok(match);
  assert.equal(match[1].includes('</script>'), false);
  assert.deepEqual(JSON.parse(match[1]), { hub: '</script><b>' });
});

test('resolveAppOrigin only trusts our own hosts', () => {
  assert.equal(resolveAppOrigin('kas-shopee-performance.vercel.app'), 'https://kas-shopee-performance.vercel.app');
  assert.equal(resolveAppOrigin('kas-shopee-performance-git-x-aaron996s-projects.vercel.app'), 'https://kas-shopee-performance-git-x-aaron996s-projects.vercel.app');
  assert.equal(resolveAppOrigin('localhost:5173'), 'http://localhost:5173');
  assert.equal(resolveAppOrigin('evil.example.com'), 'https://kas-shopee-performance.vercel.app');
  assert.equal(resolveAppOrigin(undefined), 'https://kas-shopee-performance.vercel.app');
});

function createHtmlResponse() {
  return {
    headers: {},
    statusCode: 0,
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; }
  };
}

function embeddedPayload(html) {
  return JSON.parse(html.match(/id="snapshot-data">(.*?)<\/script>/)[1]);
}

test('snapshot page embeds the packed rows into index.html', async () => {
  const origins = [];
  const handler = createSnapshotPageHandler({
    readConfig: () => ({ secret: SECRET, supabaseUrl: 'https://x', serviceRoleKey: 'k' }),
    createServiceClient: () => ({}),
    fetchRows: async (_client, request) => {
      assert.deepEqual(request, { report: 'pick', clientName: 'SPB' });
      return [{ id: 1, region: 'HCM', mau_pu: 2 }];
    },
    loadIndexHtml: async origin => { origins.push(origin); return '<html><head></head><body><div id="root"></div></body></html>'; },
    now: () => NOW
  });
  const { token } = issueSnapshotToken(SECRET, NOW);
  const res = createHtmlResponse();
  await handler({ url: `/api/snapshot-page?report=pick&table=1st&token=${encodeURIComponent(token)}`, headers: { host: 'kas-shopee-performance.vercel.app' } }, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['Content-Type'], /text\/html/);
  assert.deepEqual(embeddedPayload(res.body), { columns: ['region', 'mau_pu'], rows: [['HCM', 2]] });
  assert.deepEqual(origins, ['https://kas-shopee-performance.vercel.app']);
});

test('snapshot page embeds the error instead of data for a bad token', async () => {
  let reads = 0;
  const handler = createSnapshotPageHandler({
    readConfig: () => ({ secret: SECRET, supabaseUrl: 'https://x', serviceRoleKey: 'k' }),
    fetchRows: async () => { reads += 1; return []; },
    loadIndexHtml: async () => '<html><head></head><body></body></html>',
    now: () => NOW
  });
  const res = createHtmlResponse();
  await handler({ url: '/api/snapshot-page?report=pick&token=1.x', headers: {} }, res);
  assert.equal(res.statusCode, 401);
  assert.match(embeddedPayload(res.body).error, /Token/);
  assert.equal(reads, 0);
});

test('summary endpoint returns the dashboard summary with KA vùng and the deli fallback day', async () => {
  const requests = [];
  const handler = createSnapshotSummaryHandler({
    readConfig: () => ({ secret: SECRET, supabaseUrl: 'https://x', serviceRoleKey: 'k' }),
    createServiceClient: () => ({}),
    fetchRows: async (_client, request) => {
      requests.push(request.report);
      return request.report === 'pick'
        ? [{ client_name: 'SPB', report_date: '2026-09-27', region: 'HCM', hub: 'Key Account Warehouse Ho Chi Minh', hub_type: 'KA', mau_pu: 10, ontime_pu_1st: 5, ontime_pu_opr: 6 }]
        : [
          { client_name: 'SPB', report_date: '2026-09-26', region: 'HCM', hub: 'BC', hub_type: 'BC', mau_deli: 10, ontime_deli_1st: 9, ontime_deli_odr: 9 },
          { client_name: 'SPB', report_date: '2026-09-27', region: 'HCM', hub: 'BC', hub_type: 'BC', mau_deli: 0, ontime_deli_1st: 0, ontime_deli_odr: 0 }
        ];
    },
    now: () => NOW
  });
  const { token } = issueSnapshotToken(SECRET, NOW);
  const res = createResponse();
  await handler({ method: 'GET', url: `/api/snapshot-summary?client=SPB&token=${encodeURIComponent(token)}` }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(requests.sort(), ['deli', 'pick']);
  assert.match(res.body.text, /• HCM - KHL: 5 đơn trễ \| 1st 50\.0% \| OPR 60\.0%/);
  assert.match(res.body.markdown, /\*HCM - KHL\*/);
  assert.deepEqual(res.body.sections.map(s => s.d1), ['2026-09-27', '2026-09-26']);
});

test('summary endpoint needs a valid token', async () => {
  const handler = createSnapshotSummaryHandler({
    readConfig: () => ({ secret: SECRET, supabaseUrl: 'https://x', serviceRoleKey: 'k' }),
    fetchRows: async () => { throw new Error('should not read'); },
    now: () => NOW
  });
  const res = createResponse();
  await handler({ method: 'GET', url: '/api/snapshot-summary?token=1.x' }, res);
  assert.equal(res.statusCode, 401);
});

test('summary endpoint view=hno-rows returns HNO rows incl. CK but not KA', async () => {
  const handler = createSnapshotSummaryHandler({
    readConfig: () => ({ secret: SECRET, supabaseUrl: 'https://x', serviceRoleKey: 'k' }),
    createServiceClient: () => ({}),
    fetchRows: async (_client, request) => {
      assert.equal(request.report, 'pick');
      assert.equal(request.clientName, 'SPB');
      return [
        { report_date: '2026-09-27', region: 'HNO', hub: 'Hub BC', hub_type: 'BC', mau_pu: 10, ontime_pu_1st: 9, ontime_pu_opr: 8 },
        { report_date: '2026-09-27', region: 'HNO', hub: 'Hub GXT', hub_type: 'GXT', mau_pu: 5, ontime_pu_1st: 5, ontime_pu_opr: 4 },
        { report_date: '2026-09-27', region: 'HNO', hub: 'Hub CK Test', hub_type: 'BC', mau_pu: 7, ontime_pu_1st: 7, ontime_pu_opr: 7 },
        { report_date: '2026-09-27', region: 'HNO', hub: 'Hub KA', hub_type: 'KA', mau_pu: 3, ontime_pu_1st: 3, ontime_pu_opr: 3 },
        { report_date: '2026-09-27', region: 'HCM', hub: 'Hub HCM', hub_type: 'BC', mau_pu: 9, ontime_pu_1st: 9, ontime_pu_opr: 9 }
      ];
    },
    now: () => NOW
  });
  const { token } = issueSnapshotToken(SECRET, NOW);
  const res = createResponse();
  await handler({ method: 'GET', url: `/api/snapshot-summary?view=hno-rows&report=pick&client=SPB&token=${encodeURIComponent(token)}` }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.rows.map(r => r.hub), ['Hub BC', 'Hub GXT', 'Hub CK Test']);
});

test('summary endpoint view=hno-rows only serves pick and deli', async () => {
  const handler = createSnapshotSummaryHandler({
    readConfig: () => ({ secret: SECRET, supabaseUrl: 'https://x', serviceRoleKey: 'k' }),
    fetchRows: async () => { throw new Error('should not read'); },
    now: () => NOW
  });
  const { token } = issueSnapshotToken(SECRET, NOW);
  const res = createResponse();
  await handler({ method: 'GET', url: `/api/snapshot-summary?view=hno-rows&report=ca1&token=${encodeURIComponent(token)}` }, res);
  assert.equal(res.statusCode, 400);
});

// Fake với đủ eq / gte / order / limit cho fetchReverseSnapshot.
function fakeReverseSupabase(tables, calls = []) {
  return {
    from(table) {
      const state = { table, eq: {}, gte: {}, head: false, desc: null, limit: null };
      const query = {
        select(_columns, options = {}) { state.head = Boolean(options.head); return query; },
        eq(column, value) { state.eq[column] = value; return query; },
        gte(column, value) { state.gte[column] = value; return query; },
        order(column, { ascending } = {}) { if (ascending === false) state.desc = column; return query; },
        limit(n) { state.limit = n; return query; },
        range(from, to) { state.from = from; state.to = to; return query; },
        then(resolve) {
          calls.push({ ...state });
          let rows = (tables[table] || []).filter(r => Object.entries(state.eq).every(([k, v]) => r[k] === v)
            && Object.entries(state.gte).every(([k, v]) => r[k] >= v));
          if (state.head) return resolve({ count: rows.length, error: null });
          if (state.desc) rows = [...rows].sort((a, b) => String(b[state.desc]).localeCompare(String(a[state.desc])));
          if (state.limit !== null) rows = rows.slice(0, state.limit);
          else if (state.from !== undefined) rows = rows.slice(state.from, state.to + 1);
          return resolve({ data: rows, error: null });
        }
      };
      return query;
    }
  };
}

test('fetchReverseSnapshot reads recent history and only the latest backlog snapshot of SPE Reverse', async () => {
  const now = Date.UTC(2026, 10, 20, 3, 0);
  const tables = {
    kas_reverse_history: [
      { id: 1, report_date: '2026-11-01', client_name: 'SPE Reverse' },
      { id: 2, report_date: '2026-11-15', client_name: 'SPE Reverse' },
      { id: 3, report_date: '2026-11-19', client_name: 'SPE Reverse' },
      { id: 4, report_date: '2026-11-19', client_name: 'SPB' }
    ],
    kas_reverse_backlog: [
      { id: 1, snapshot_date: '2026-11-19', client_name: 'SPE Reverse', backlog_orders: 1 },
      { id: 2, snapshot_date: '2026-11-20', client_name: 'SPE Reverse', backlog_orders: 2 },
      { id: 3, snapshot_date: '2026-11-20', client_name: 'SPE Reverse', backlog_orders: 3 }
    ]
  };
  const calls = [];
  const result = await fetchReverseSnapshot(fakeReverseSupabase(tables, calls), now);
  assert.deepEqual(result.history.map(r => r.id), [2, 3], 'cửa sổ 10 ngày, đúng client');
  assert.deepEqual(result.backlog.map(r => r.id), [2, 3], 'chỉ snapshot mới nhất');
  assert.ok(calls.some(c => c.table === 'kas_reverse_history' && c.gte.report_date === '2026-11-10'));
  const wide = await fetchReverseSnapshot(fakeReverseSupabase(tables), now, { historyDays: 70 });
  assert.deepEqual(wide.history.map(r => r.id), [1, 2, 3], 'historyDays nới cửa sổ cho caption WTD/MTD');

  const empty = await fetchReverseSnapshot(fakeReverseSupabase({ kas_reverse_history: tables.kas_reverse_history, kas_reverse_backlog: [] }), now);
  assert.deepEqual(empty.backlog, [], 'chưa có snapshot nào → mảng rỗng, không lỗi');
});

test('reverse report goes through fetchSnapshotRows and packSnapshotPayload as two packed sources', async () => {
  const tables = {
    kas_reverse_history: [{ id: 1, report_date: new Date().toISOString().slice(0, 10), client_name: 'SPE Reverse', hub: 'A', synced_at: 'x' }],
    kas_reverse_backlog: [{ id: 1, snapshot_date: '2026-11-20', client_name: 'SPE Reverse', wh_id: '1', backlog_orders: 2 }]
  };
  const fetched = await fetchSnapshotRows(fakeReverseSupabase(tables), { report: 'reverse', clientName: 'SPB' });
  const payload = packSnapshotPayload('reverse', fetched);
  assert.deepEqual(payload.history.columns, ['report_date', 'client_name', 'hub']);
  assert.deepEqual(payload.backlog.columns, ['snapshot_date', 'client_name', 'wh_id', 'backlog_orders']);
  assert.deepEqual(packSnapshotPayload('pick', [{ id: 1, a: 1 }]), { columns: ['a'], rows: [[1]] }, 'bảng thường vẫn là một mảng gói');
});

test('reverse views are addressable by report + table and need no client', () => {
  const parsed = parseSnapshotParams('?report=reverse&table=all&token=t');
  assert.equal(parsed.error, undefined);
  assert.deepEqual([parsed.view.module, parsed.view.table], ['reverse', 'all']);
  assert.ok(parseSnapshotParams('?report=reverse&table=nope&token=t').error);
});

test('summary endpoint view=reverse-report needs a login and returns the packed Reverse payload', async () => {
  const history = [{ report_date: '2026-11-19', region: 'HCM', hub: 'A', hub_type: 'BC KD', client_name: 'SPE Reverse', mau_pu: 10, pud: 8, wh_id: '1' }];
  const handler = createSnapshotSummaryHandler({
    readUserConfig: () => ({}),
    authenticate: async authHeader => {
      if (authHeader !== 'Bearer ok') throw new ChatError('CHAT_UNAUTHORIZED', 'Phiên đăng nhập không hợp lệ.', 401);
      return { serviceClient: {} };
    },
    fetchReverse: async () => ({ history, backlog: [] }),
    now: () => NOW
  });
  const denied = createResponse();
  await handler({ method: 'GET', url: '/api/snapshot-summary?view=reverse-report', headers: {} }, denied);
  assert.equal(denied.statusCode, 401);

  const res = createResponse();
  await handler({ method: 'GET', url: '/api/snapshot-summary?view=reverse-report', headers: { authorization: 'Bearer ok' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(res.body), ['history', 'backlog']);
  assert.equal(res.body.history.rows.length, 1);
  assert.equal(res.body.backlog.rows.length, 0);
});

test('summary endpoint view=reverse-caption returns the Telegram caption built from the Reverse history', async () => {
  const historyOptions = [];
  const handler = createSnapshotSummaryHandler({
    readConfig: () => ({ secret: SECRET, supabaseUrl: 'https://x', serviceRoleKey: 'k' }),
    createServiceClient: () => ({}),
    fetchReverse: async (_client, _now, options) => {
      historyOptions.push(options);
      return {
      history: [{ report_date: '2026-09-27', region: 'HNO', hub: 'Bưu cục X', hub_type: 'BC', client_name: 'SPE Reverse', mau_pu: 10, ontime_pu_opr: 0, pud: 5 }],
      backlog: []
      };
    },
    now: () => NOW
  });
  const { token } = issueSnapshotToken(SECRET, NOW);
  const res = createResponse();
  await handler({ method: 'GET', url: `/api/snapshot-summary?view=reverse-caption&token=${encodeURIComponent(token)}` }, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.body.caption, /^Tỷ lệ LTC của BCKD:\nngày N-1 \(27\/09\): –\n/);
  assert.match(res.body.caption, /Tỷ lệ LTC của BC:\nngày N-1 \(27\/09\): 50\.0%\n/);
  assert.match(res.body.caption, /Tỷ lệ LTC của Toàn quốc:\nngày N-1 \(27\/09\): 50\.0%\n/);
  assert.deepEqual(historyOptions, [{ historyDays: 70 }], 'caption đọc đủ lịch sử tới đầu tháng trước');
});

test('summary endpoint view=reverse-caption needs a token and answers 404 without history', async () => {
  const base = {
    readConfig: () => ({ secret: SECRET, supabaseUrl: 'https://x', serviceRoleKey: 'k' }),
    createServiceClient: () => ({}),
    fetchReverse: async () => ({ history: [], backlog: [] }),
    now: () => NOW
  };
  const denied = createResponse();
  await createSnapshotSummaryHandler(base)({ method: 'GET', url: '/api/snapshot-summary?view=reverse-caption&token=1.x' }, denied);
  assert.equal(denied.statusCode, 401);
  const { token } = issueSnapshotToken(SECRET, NOW);
  const empty = createResponse();
  await createSnapshotSummaryHandler(base)({ method: 'GET', url: `/api/snapshot-summary?view=reverse-caption&token=${encodeURIComponent(token)}` }, empty);
  assert.equal(empty.statusCode, 404);
});
