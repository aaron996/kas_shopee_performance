// Báo cáo tự động SPE Reverse (gửi Telegram bằng ảnh chụp của /snapshot, xem docs/reverse-auto-report.md).
// Hai nguồn: kas_reverse_history (% PUD, vol theo ngày) và kas_reverse_backlog (ảnh backlog hằng ngày). Logic nằm ở đây,
// thuần hàm, để /snapshot và tab "Báo cáo tự động" dùng chung và test được.
import { MIEN_REGIONS, MIEN_ORDER } from '../data/defaultDataset.js';
import { normalizeDashboardRows, getHubType, canonicalHubType, khlRegionOf, KHL_HUB_TYPE, formatPct } from './dataProcessor.js';

export const REPORT_DAYS = 7;
// Gán lấy theo đội pick: liệt kê đủ mọi kho BC KD (KA không cắt top).
export const BACKLOG_TOP = Infinity;
export const UNKNOWN_REGION = 'Chưa rõ vùng';
export const AHM_HUB_TYPE = 'Ahamove';
export const BCKD_HUB_TYPE = 'BC KD';

// Vùng thường theo thứ tự Miền. Vùng con của loại Hub riêng ("HNO - KHL", "HNO - CK", "GXT - Bắc"…) có " - " và gộp vào "Khác".
const MIEN_FLAT = MIEN_ORDER.flatMap(mien => MIEN_REGIONS[mien]).filter(region => !region.includes(' - '));
const num = value => Number(value) || 0;
const regionOf = row => {
  const region = String(row.region ?? '').trim();
  return !region || region.toUpperCase() === 'N/A' ? '' : region;
};

// % PUD = pud / mau_pu, cùng định nghĩa PUD của app (src/data/metricGlossary.js, docs/reverse-pud.md). (trước 30/11) `pud` không là tập con của
// `mau_pu` nên tỷ lệ có thể vượt 100% (không cắt). Mẫu bằng 0 thì không có tỷ lệ (null, hiện "–").
export const pudRateOf = (vol, pud) => (vol > 0 ? (pud / vol) * 100 : null);

// Mã tỉnh trong tên kho BC KD, ví dụ "(HNO) KD Cầu Giấy" → Hà Nội. Theo địa giới sau sáp nhập: Bình Dương → TP.HCM,
// Vĩnh Phúc → Phú Thọ. Mã lạ thì hiện nguyên mã để người xem thấy và bổ sung vào đây.
export const PROVINCE_BY_CODE = Object.freeze({
  HCM: 'Hồ Chí Minh', BDU: 'Hồ Chí Minh', HNO: 'Hà Nội', HYE: 'Hưng Yên', NAN: 'Nghệ An',
  THO: 'Thanh Hóa', NBI: 'Ninh Bình', VPH: 'Phú Thọ', PTH: 'Phú Thọ'
});
export const UNKNOWN_PROVINCE = 'Chưa rõ tỉnh';
export const OTHER_REGION = 'Khác';
export const provinceOfHub = hub => {
  const code = /^\(([^)]+)\)/.exec(String(hub ?? '').trim())?.[1]?.trim().toUpperCase();
  return code ? (PROVINCE_BY_CODE[code] ?? code) : UNKNOWN_PROVINCE;
};

const PARTNER_ORDER = ['AHM', 'BC', 'BC KD', 'GXT', KHL_HUB_TYPE];
const partnerLabel = type => (type === AHM_HUB_TYPE ? 'AHM' : type);

const emptyCell = () => ({ vol: 0, pud: 0 });
const addTo = (cell, row) => { cell.vol += num(row.mau_pu); cell.pud += num(row.pud); };

/** 7 ngày gần nhất có trong dữ liệu (dữ liệu đã tính đến D-1). */
export function reportDates(historyRows, days = REPORT_DAYS) {
  return [...new Set(historyRows.map(row => row.report_date).filter(Boolean))].sort().slice(-days);
}

/**
 * % PUD và vol theo ngày, cùng cấu trúc báo cáo KA yêu cầu: (1) theo loại Hub, (2) BC KD theo tỉnh, (3) Nationwide theo vùng.
 * Mỗi mục có dòng Tổng cộng từ chính các dòng nguồn của mục đó. Vùng và loại Hub đi qua bước chuẩn hoá của dashboard
 * (KHL, CK, GXT theo miền); vùng con của KHL/CK/GXT và đơn chưa rõ vùng gộp vào dòng "Khác" của mục vùng để dòng Tổng khớp.
 */
export function buildPudTables(historyRows, { days = REPORT_DAYS } = {}) {
  const dates = reportDates(historyRows, days);
  const inWindow = new Set(dates);
  const rows = normalizeDashboardRows(historyRows.filter(row => inWindow.has(row.report_date)));
  const makeSection = (key, title, rowHeader) => ({ key, title, rowHeader, groups: new Map(), total: dates.map(emptyCell) });
  const sections = {
    partner: makeSection('partner', 'Loại Hub', 'Loại Hub'),
    province: makeSection('province', 'BC KD theo tỉnh', 'Tỉnh'),
    region: makeSection('region', 'Nationwide theo vùng', 'Vùng')
  };
  const add = (section, label, index, row) => {
    if (!section.groups.has(label)) section.groups.set(label, { key: `${section.key}:${label}`, label, cells: dates.map(emptyCell) });
    addTo(section.groups.get(label).cells[index], row);
    addTo(section.total[index], row);
  };
  rows.forEach(row => {
    const index = dates.indexOf(row.report_date);
    const hubType = String(getHubType(row)).trim();
    add(sections.partner, partnerLabel(hubType) || 'Khác', index, row);
    if (hubType === BCKD_HUB_TYPE) add(sections.province, provinceOfHub(row.hub), index, row);
    const region = regionOf(row);
    add(sections.region, MIEN_FLAT.includes(region) ? region : OTHER_REGION, index, row);
  });

  const volOf = group => group.cells.reduce((acc, cell) => acc + cell.vol, 0);
  // vol7: tổng đơn mới cả cửa sổ, hiện ở cột "Vol 7N" cạnh % PUD.
  const finish = group => ({ ...group, vol7: volOf(group), cells: group.cells.map(cell => ({ ...cell, rate: pudRateOf(cell.vol, cell.pud) })) });
  const rank = (order, label) => { const i = order.indexOf(label); return i < 0 ? order.length : i; };
  const finishSection = (section, sorter, totalLabel) => ({
    key: section.key,
    title: section.title,
    rowHeader: section.rowHeader,
    rows: [...section.groups.values()].filter(group => volOf(group) > 0).sort(sorter).map(finish),
    total: finish({ key: `${section.key}:total`, label: totalLabel, kind: 'total', cells: section.total })
  });
  const byVolume = (a, b) => volOf(b) - volOf(a) || a.label.localeCompare(b.label, 'vi');
  return {
    dates,
    sections: [
      finishSection(sections.partner, (a, b) => rank(PARTNER_ORDER, a.label) - rank(PARTNER_ORDER, b.label) || a.label.localeCompare(b.label), 'Tổng'),
      finishSection(sections.province, byVolume, 'Tổng BC KD'),
      finishSection(sections.region, (a, b) => rank([...MIEN_FLAT, OTHER_REGION], a.label) - rank([...MIEN_FLAT, OTHER_REGION], b.label), 'Tổng')
    ]
  };
}

const shortHubName = name => String(name ?? '').trim().replace(/^\(([^)]+)\)\s*/, '$1 ');
const L7_AGES = new Set(['1-3', '4-7']);

// Loại Hub của dòng backlog: kho KHL nhận theo mã kho, còn lại đổi nhãn viết tắt của BI (KD → BC KD, AHM → Ahamove).
const backlogHubType = row => (khlRegionOf({ wh_id: row.wh_id }) ? KHL_HUB_TYPE : canonicalHubType(row.hub_type));

/** wh_id → tên kho, từ lịch sử Reverse (ngày mới nhất thắng). Bảng backlog chỉ có mã kho. */
export function hubNamesByWhId(historyRows) {
  const names = new Map();
  [...historyRows].sort((a, b) => String(a.report_date).localeCompare(String(b.report_date))).forEach(row => {
    const id = String(row.wh_id ?? '').trim();
    if (id && row.hub) names.set(id, row.hub);
  });
  return names;
}

/**
 * Gán lấy BC KD của snapshot mới nhất: đơn chưa lấy thành công có tuổi tồn ≤ 7 ngày (1-3 và 4-7), chia theo số lần gán lấy
 * (0 / 1-2 / 3+ của job backlog); `total` = cộng ba nhóm = backlog tuyệt đối của kho. Kho chỉ còn đơn tồn quá 7 ngày không hiện.
 * Mặc định liệt kê mọi kho (xếp theo Gán 0 giảm dần, cùng g0 thì theo total); `top` chỉ cắt danh sách hiển thị, dòng Tổng luôn là của mọi kho BC KD.
 */
export function buildBacklogTable(backlogRows, historyRows = [], { top = BACKLOG_TOP } = {}) {
  const snapshotDate = backlogRows.reduce((latest, row) => (String(row.snapshot_date) > latest ? String(row.snapshot_date) : latest), '');
  if (!snapshotDate) return null;
  const names = hubNamesByWhId(historyRows);
  const byHub = new Map();
  const blank = () => ({ g0: 0, g12: 0, g3: 0, total: 0 });
  const total = blank();
  const bump = (target, row) => {
    if (!L7_AGES.has(row.age_bucket)) return;
    const orders = num(row.backlog_orders);
    if (row.assign_bucket === '0') target.g0 += orders;
    else if (row.assign_bucket === '1-2') target.g12 += orders;
    else if (row.assign_bucket === '3+') target.g3 += orders;
    else return;
    target.total += orders;
  };
  backlogRows.forEach(row => {
    if (String(row.snapshot_date) !== snapshotDate || backlogHubType(row) !== BCKD_HUB_TYPE) return;
    const whId = String(row.wh_id ?? '').trim();
    if (!byHub.has(whId)) byHub.set(whId, blank());
    bump(byHub.get(whId), row);
    bump(total, row);
  });
  const list = [...byHub.entries()].filter(([, values]) => values.total > 0).map(([whId, values]) => ({
    whId,
    name: whId ? (names.has(whId) ? shortHubName(names.get(whId)) : `Kho ${whId}`) : 'Chưa rõ kho',
    ...values
  })).sort((a, b) => b.g0 - a.g0 || b.total - a.total || a.name.localeCompare(b.name, 'vi'));
  return { snapshotDate, rows: list.slice(0, top), hubCount: list.length, total };
}

/** Mô hình của tấm hình báo cáo: bảng % PUD (null khi chưa có lịch sử) và bảng gán lấy (null khi chưa có snapshot backlog). */
export function buildReverseSheet(historyRows, backlogRows) {
  const tables = buildPudTables(historyRows);
  return {
    tables: tables.dates.length ? tables : null,
    backlog: buildBacklogTable(backlogRows, historyRows)
  };
}

const CAPTION_HUB_TYPES = ['AHM', 'BC', 'BC KD'];
const CAPTION_DIVIDER = '—————————————';
const shortDate = day => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/**
 * Caption gửi kèm ảnh Telegram (LTC = lấy thành công = % PUD của bảng "Loại Hub"): từng loại Hub và Toàn quốc ở ngày mới nhất có trong
 * lịch sử, rồi Toàn quốc 7 ngày (cộng tử và mẫu cả cửa sổ rồi mới chia, không lấy trung bình bảy tỷ lệ). "Toàn quốc" là dòng Tổng của
 * bảng Loại Hub, gồm mọi loại Hub (AHM, BC, BC KD, GXT, KHL…) nên lớn hơn tổng ba dòng liệt kê. Ngày ghi theo dữ liệu thật,
 * không ghi "N-1", để dữ liệu trễ nhìn là biết. Trả null khi chưa có lịch sử.
 */
export function buildReverseCaption(historyRows) {
  const tables = buildPudTables(historyRows);
  if (!tables.dates.length) return null;
  const partner = tables.sections.find(section => section.key === 'partner');
  const last = tables.dates.length - 1;
  const day = shortDate(tables.dates[last]);
  const hubRate = label => partner.rows.find(row => row.label === label)?.cells[last].rate ?? null;
  const window = partner.total.cells.reduce((acc, cell) => ({ vol: acc.vol + cell.vol, pud: acc.pud + cell.pud }), { vol: 0, pud: 0 });
  return [
    `Tỷ lệ LTC ngày ${day}:`,
    ...CAPTION_HUB_TYPES.map(label => `- ${label} đạt ${formatPct(hubRate(label))}`),
    CAPTION_DIVIDER,
    `Toàn quốc ngày ${day}:`,
    `LTC đạt ${formatPct(partner.total.cells[last].rate)}`,
    CAPTION_DIVIDER,
    'Toàn Quốc L7D:',
    `LTC đạt ${formatPct(pudRateOf(window.vol, window.pud))}`
  ].join('\n');
}
