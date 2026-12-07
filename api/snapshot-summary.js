import { fetchSnapshotRows, fetchReverseSnapshot, packSnapshotPayload, CAPTION_HISTORY_DAYS } from '../server/snapshot/data.js';
import { authenticateRequest } from '../server/chat/auth.js';
import { readCodSmsConfig } from '../server/cod-sms/config.js';
import { ChatError, toPublicError } from '../server/chat/errors.js';
import { readSnapshotConfig, createSnapshotServiceClient, resolveSnapshotRequest } from '../server/snapshot/request.js';
import { sendJson } from '../server/chat/sse.js';
import { scopeSnapshotRows, scopeHnoReportRows, SNAPSHOT_VIEWS } from '../src/utils/snapshotView.js';
import { buildReverseCaption } from '../src/utils/reverseAutoReport.js';
import { buildExecutiveSummary, formatExecutiveSummary, formatExecutiveSummaryMarkdown } from '../src/utils/executiveSummary.js';

// "Nhận xét D-1" for the n8n daily Telegram report: the same text as the
// dashboard's ExecutiveSummaryModal, built from the same rows (KA vùng,
// every vùng and hub type — the dashboard's default scope).
// `?view=reverse-report` is the same data the /snapshot Reverse pictures embed, for the in-app
// "Báo cáo tự động" tab; it is gated by the user's login (Bearer), not the snapshot token.
// `?view=reverse-caption&token=…` returns { caption }: the Telegram caption of the Reverse picture (LTC of BC KD / BC / AHM / nationwide: D-1, WTD and MTD vs the previous week / month, plus the 3 worst BC),
// built from the same history rows as the picture so the two always agree.
// `?view=hno-rows&report=pick|deli` instead returns the rows of the HNO Telegram
// report, scoped like the dashboard (see scopeHnoReportRows). It lives here to
// stay under Vercel Hobby's 12-function cap.
export const maxDuration = 60;

const HNO_ROW_REPORTS = ['pick', 'deli'];

export function createSnapshotSummaryHandler(dependencies = {}) {
  const getConfig = dependencies.readConfig ?? readSnapshotConfig;
  const createServiceClient = dependencies.createServiceClient ?? createSnapshotServiceClient;
  const fetchRows = dependencies.fetchRows ?? fetchSnapshotRows;
  const now = dependencies.now ?? Date.now;
  const authenticate = dependencies.authenticate ?? authenticateRequest;
  const readUserConfig = dependencies.readUserConfig ?? (() => readCodSmsConfig(process.env, { requireScoring: false }));
  const fetchReverse = dependencies.fetchReverse ?? fetchReverseSnapshot;

  return async (req, res) => {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      sendJson(res, 405, { error: { code: 'SNAPSHOT_METHOD', message: 'Chỉ hỗ trợ GET.' } });
      return;
    }
    if (new URL(req.url, 'http://localhost').searchParams.get('view') === 'reverse-report') {
      try {
        const { serviceClient } = await authenticate(req.headers.authorization, readUserConfig());
        sendJson(res, 200, packSnapshotPayload('reverse', await fetchReverse(serviceClient, now())));
      } catch (error) {
        if (!(error instanceof ChatError)) console.error('Reverse report read failed:', error);
        const publicError = error instanceof ChatError ? toPublicError(error)
          : { status: 503, code: 'SNAPSHOT_READ_FAILED', message: 'Không đọc được dữ liệu báo cáo.' };
        sendJson(res, publicError.status, { error: { code: publicError.code, message: publicError.message } });
      }
      return;
    }
    const config = getConfig();
    const request = resolveSnapshotRequest(config, req.url, now(), { requireReport: false });
    if (request.error) {
      const { status, ...error } = request.error;
      sendJson(res, status, { error });
      return;
    }

    if (new URL(req.url, 'http://localhost').searchParams.get('view') === 'reverse-caption') {
      try {
        const { history, backlog } = await fetchReverse(createServiceClient(config), now(), { historyDays: CAPTION_HISTORY_DAYS });
        const caption = buildReverseCaption(history, backlog);
        if (!caption) {
          sendJson(res, 404, { error: { code: 'SNAPSHOT_NO_DATA', message: 'Chưa có lịch sử Reverse.' } });
          return;
        }
        sendJson(res, 200, { caption });
      } catch (error) {
        console.error('Reverse caption failed:', error);
        sendJson(res, 503, { error: { code: 'SNAPSHOT_READ_FAILED', message: 'Không đọc được dữ liệu báo cáo.' } });
      }
      return;
    }

    if (new URL(req.url, 'http://localhost').searchParams.get('view') === 'hno-rows') {
      if (!HNO_ROW_REPORTS.includes(request.report)) {
        sendJson(res, 400, { error: { code: 'SNAPSHOT_INVALID_REQUEST', message: 'report phải là pick hoặc deli.' } });
        return;
      }
      try {
        const rows = await fetchRows(createServiceClient(config), request);
        sendJson(res, 200, { rows: scopeHnoReportRows(rows) });
      } catch (error) {
        console.error('Snapshot HNO rows failed:', error);
        sendJson(res, 503, { error: { code: 'SNAPSHOT_READ_FAILED', message: 'Không đọc được dữ liệu báo cáo.' } });
      }
      return;
    }

    try {
      const client = createServiceClient(config);
      const { clientName } = request;
      const [pickRows, deliRows] = await Promise.all([
        fetchRows(client, { report: 'pick', clientName }),
        fetchRows(client, { report: 'deli', clientName })
      ]);
      const summary = buildExecutiveSummary(
        scopeSnapshotRows(pickRows, SNAPSHOT_VIEWS['pick:1st']).rows,
        scopeSnapshotRows(deliRows, SNAPSHOT_VIEWS['deli:1st']).rows,
        clientName
      );
      sendJson(res, 200, {
        text: formatExecutiveSummary(summary),
        markdown: formatExecutiveSummaryMarkdown(summary),
        sections: (summary?.sections || []).map(s => ({ title: s.metrics.title, d1: s.d1, prev: s.prev }))
      });
    } catch (error) {
      console.error('Snapshot summary failed:', error);
      sendJson(res, 503, { error: { code: 'SNAPSHOT_READ_FAILED', message: 'Không đọc được dữ liệu báo cáo.' } });
    }
  };
}

export default createSnapshotSummaryHandler();
