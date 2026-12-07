# Báo cáo tự động SPE Reverse (Telegram)

Báo cáo hằng ngày cho team KA, gửi vào group Telegram bằng ảnh chụp của trang `/snapshot` (cùng luồng với
[n8n-snapshot.md](n8n-snapshot.md)). **Một tấm hình** giống file mẫu KA, kiểu dáng theo design system của app (token, thẻ metric-block, đầu bảng như mtx-table):

- Cột trái, % PUD (đơn đã lấy tới hết ngày / đơn mới trong ngày, theo ngày hẹn lấy; xem [reverse-pud.md](reverse-pud.md)) 7 ngày gần nhất + cột Vol 7N (tổng đơn mới 7 ngày): theo loại Hub (AHM, BC, BC KD, GXT, KHL), BC KD theo tỉnh,
  Nationwide theo vùng; mỗi bảng có dòng Tổng.
- Cột phải, **Gán lấy** BC KD theo kho (đội pick): đủ mọi kho chia hai nửa cạnh nhau, xếp theo cột Gán 0 giảm dần, cột Gán 0 / 1–2 / ≥3 lần và Tổng (cộng ba cột = backlog tuyệt đối), chỉ tính đơn tồn ≤ 7 ngày; kho chỉ còn đơn tồn quá 7 ngày không hiện;
  dòng Tổng BC KD nằm ngay dưới tiêu đề.

```
https://kas-shopee-performance.vercel.app/snapshot?report=reverse&table=all&token=<token>
```

Token lấy ở `POST /api/snapshot-token` như các ảnh khác. Không cần `client`: Reverse luôn là `SPE Reverse`. Ảnh rộng khoảng 1.450 px, chụp
với viewport ≥ 1.500 px và chụp full page (chiều cao khoảng 1.050 px).

## Caption kèm ảnh

Caption là tin nhắn dựng sẵn, LTC = lấy thành công = % PUD (`buildReverseCaption` trong `src/utils/reverseAutoReport.js`). Bốn khối, ngăn bởi dòng `—————————————`:

```
Tỷ lệ LTC của BCKD:
ngày N-1 (dd/MM): x.x%
WTD: x.x%, tăng/giảm x.x% so với WTD tuần trước
MTD: x.x%, tăng/giảm x.x% so với MTD tháng trước
top 3 BC chưa LTC nhiều nhất ngày N-1:
<tên kho>: x.x% LTC (pud/mau_pu)      (×3)
—————————————
Tỷ lệ LTC của BC:        (cùng cấu trúc)
—————————————
Tỷ lệ LTC của AHM:       (N-1, WTD, MTD; không có top 3)
—————————————
Tỷ lệ LTC của Toàn quốc: (N-1, WTD, MTD; không có top 3)
```

- N-1 = ngày mới nhất có trong `kas_reverse_history` (in kèm ngày thật, dữ liệu trễ nhìn là biết). Loại Hub không có đơn hiện `–`.
- WTD = thứ Hai → N-1; so với cùng số ngày của tuần trước. MTD = mùng 1 → N-1; so với mùng 1 → cùng ngày của tháng trước (tháng trước ngắn hơn thì cắt ở ngày cuối).
  Mỗi kỳ cộng `pud` và `mau_pu` rồi mới chia (không lấy trung bình tỷ lệ theo ngày). Kỳ trước chưa có dữ liệu thì ghi "chưa có … để so sánh".
- Chênh lệch **tăng/giảm là điểm %** (LTC kỳ này − LTC kỳ trước), không phải % tương đối.
- Top 3 = 3 kho BC KD (hoặc BC) có **nhiều đơn chưa LTC nhất** ngày N-1, xếp theo đơn chưa LTC giảm dần (hoà thì LTC thấp hơn trước). Đơn chưa LTC = `mau_pu − pud` = đơn hẹn lấy N-1 chưa lấy thành công tới hết N-1 (dùng để xếp hạng). Mỗi dòng ghi LTC của kho và `(pud/mau_pu)`, ví dụ `HNO KD Cầu Giấy: 40.0% LTC (40/100)`. Không còn số liệu gán lấy trong tin.
- Toàn quốc = mọi loại Hub (AHM, BC, BC KD, GXT, KHL…), nên không bằng tổng ba khối còn lại.
- n8n lấy caption bằng `GET /api/snapshot-summary?view=reverse-caption&token=<token>` → `{ caption }` (cùng token với ảnh; 404 khi chưa có lịch sử).
  Cùng một hàm dựng tin cho mọi kênh (Telegram, GTalk). Endpoint đọc lịch sử 70 ngày (`CAPTION_HISTORY_DAYS`, đủ tới đầu tháng trước); ảnh vẫn chỉ đọc 10 ngày.
  Gửi `caption` làm caption của `sendPhoto` thay cho chuỗi tự ghép ở node `Tao URL anh`.
  **Giới hạn caption Telegram là 1.024 ký tự**; tin này tối đa khoảng 960 ký tự kể cả với tên kho rất dài (~26 ký tự). Nếu bị Telegram từ chối thì gửi ảnh không caption rồi gửi `caption` bằng `sendMessage` (giới hạn 4.096).

## Nguồn và cách tính

- **% PUD / vol**: bảng `kas_reverse_history` (datajob `data_job_daily_reverse`, tab `reverse` → Apps Script `syncReverseHistory`).
  % PUD = `SUM(pud) / SUM(mau_pu)` (định nghĩa PUD của app, `metricGlossary.js`); `pud` chỉ gồm đơn mới của ngày d đã lấy tới hết D-1 nên `pud <= mau_pu` (xem [reverse-pud.md](reverse-pud.md)).
  Trước đây cột trái là % OPR (`ontime_pu_opr / mau_pu`), đối chiếu được với cột "Ontime Success" của file mẫu KA (05/11: 42,45% so với 42,48%); đã đổi sang PUD theo yêu cầu.
  Vol = `mau_pu`. Dữ liệu tính đến D-1; ảnh lấy 7 ngày mới nhất có trong bảng.
- **Backlog BCKD**: snapshot mới nhất của `kas_reverse_backlog` (datajob `data_job_daily_reverse_backlog`, tab `reverse_backlog` →
  `syncReverseBacklog`). Bucket gán lấy giữ nguyên của job: `0 / 1-2 / 3+`. Chỉ lấy tuổi tồn `1-3` + `4-7` (≤ 7 ngày); nhóm `8-14` không dùng. Mẫu KA không có cột tuổi tồn.
- Mỗi bảng % PUD/vol có Tổng riêng từ các dòng nguồn của bảng đó. Vùng, KHL, CK, GXT đi qua
  `normalizeDashboardRows` như dashboard; GXT, KHL và đơn chưa rõ vùng gộp vào dòng "Khác" của bảng vùng. Tỉnh của BC KD lấy từ mã trong tên kho (`(HNO) KD …` → Hà Nội, `PROVINCE_BY_CODE`), mã lạ hiện nguyên mã. BCKD của backlog nhận theo `hub_type = KD` (job tự gắn), kho KHL theo `wh_id`.
- **Tên kho**: backlog chỉ có `wh_id`; tên lấy từ `kas_reverse_history.hub` theo `wh_id` (cột mới, migration
  `20261120090000_kas_reverse_history_wh_id.sql`). Chưa có tên thì hiện `Kho <wh_id>`.
- Logic nằm ở `src/utils/reverseAutoReport.js` (test: `reverseAutoReport.test.mjs`), vẽ ở `src/modules/auto-report/`,
  đọc dữ liệu ở `fetchReverseSnapshot` (`server/snapshot/data.js`, service role).

## Triển khai

1. Chạy migration `20261120090000_kas_reverse_history_wh_id.sql`.
2. Dán lại `reverse-history-sync.gs` (gửi thêm `wh_id`). Các dòng cũ có `wh_id = null` cho tới khi sync hằng ngày ghi lại cửa sổ
   14 ngày; tên kho chỉ cần ngày mới nhất nên đủ ngay sau lần sync đầu.
3. n8n: thêm ba URL vào danh sách bảng cần chụp (như 9 bảng của Pick/Deli) rồi gửi ảnh vào group.

## Lịch chạy (kiểm tra ngày 20/11/2026)

| Bước | Lịch |
| --- | --- |
| `data_job_daily_reverse` (#967) | Daily 05:50 trên ai-portal; lần chạy cuối ghi 11:47 ICT ngày 20/11 dù lịch 05:50, chưa rõ vì sao |
| `data_job_daily_reverse_backlog` (#1004) | **Manual only**, lần chạy cuối ghi 11/11, trạng thái Running |
| Apps Script `syncReverseHistory` | trigger ~09:00 (`REVERSE_TRIGGER_HOUR`) |
| Apps Script `syncReverseBacklog` | trigger ~09:15 |

"09:00 / 09:15" là giờ trigger Apps Script (phía đồng bộ sang Supabase), không phải giờ chạy của datajob. Số `synced_at` trên Supabase:
snapshot backlog 19/11 ghi lúc 09:17 ngày 20/11, còn lịch sử và snapshot 20/11 ghi lúc 10:23 ngày 20/11 (có vẻ chạy tay).
Datajob backlog đang manual mà vẫn có snapshot hằng ngày trên Supabase, nên chưa rõ ai làm mới tab `reverse_backlog`.

Khuyến nghị: đặt lịch hằng ngày cho #1004 (sau #967), và đặt cron n8n sau giờ trigger Apps Script (≥ 09:35). Hai Apps Script từ chối
ghi khi nguồn cũ (lịch sử phải đủ đến hôm qua, backlog phải là snapshot hôm nay hoặc hôm qua), nên dữ liệu cũ không lọt vào ảnh. Ảnh
backlog ghi rõ ngày snapshot ở tiêu đề để nhìn là biết có tươi hay không.

## Kiểm tra chênh lệch giữa hai job (20/11/2026)

So backlog snapshot 20/11 với số đơn chưa lấy (`mau_pud − pud`) của lịch sử ngày 19/11: BC KD 2.334 so với 2.215 (+5%), GXT 15/15, KHL 19/19;
các kho BC KD lớn lệch dưới 7 đơn. Nguyên nhân còn là giả thuyết (job backlog tính cả `picking`, tính theo `CreatedDate` thay vì
`loaddate_final`, chụp ngày 20/11 thay vì cuối ngày 19/11). Vì vậy bảng gán lấy và backlog tuyệt đối đều lấy từ job backlog.

## Tab "Báo cáo tự động" (app)

Module `auto-report` (sidebar, nhóm Operation insights, ngay dưới "Đơn nghi vấn COD", `requiresAuth`) hiển thị lại đúng tấm hình gửi Telegram (cùng component `ReverseReportSheet`).
- Dữ liệu: `GET /api/snapshot-summary?view=reverse-report` với `Authorization: Bearer <phiên đăng nhập>` (không dùng token snapshot). Cùng payload
  `{ history, backlog }` như `/snapshot`; dựng mô hình ở `src/utils/reverseReportClient.js`. Hai bảng gốc chỉ có quyền service_role nên phải qua endpoint.
  Gộp vào `snapshot-summary` để giữ `api/` dưới giới hạn 12 function của Vercel Hobby.
- Không có `requiredDatasets` (không dùng dataset chung); tab tự giữ trạng thái chờ: skeleton `LoadingScreen` ngay từ render đầu, giữ dữ liệu cũ khi tải lại,
  báo lỗi + "Thử lại". Chỉ hiện "Chưa có …" sau khi tải xong mà thật sự rỗng.
- Nút bảng màu (cạnh phần giới thiệu) tô các ô % PUD, dùng chung cài đặt `pud` với Chi tiết Vùng/Hub; mặc định tô theo thang min → max của từng bảng, xem [kpi-conditional-formatting.md](kpi-conditional-formatting.md). Ảnh gửi Telegram dùng thang mặc định.
- Header ẩn Client/Vùng/Loại Hub và CSV qua `scopeSupport.js` (`SCOPE_FILTERLESS_TABS`). Bảng riêng, không dùng `KpiMatrixTable`: xem ngoại lệ trong `DESIGN.md`.

## Khác biệt so với file mẫu KA (chưa xử lý được)

- **Gán lấy**: job backlog chỉ có nhóm `0 / 1-2 / 3+`, mẫu của KA tách 0 / 1 / 2 / 3.
- Chỉ số % của mẫu KA là OPR, còn báo cáo hiện là PUD nên không còn đối chiếu trực tiếp với mẫu. Đối chiếu cũ (OPR) 30/10–05/11 với `kas_reverse_history` lệch dưới 1 điểm % (dữ liệu job được ghi lại sau đó).

## n8n

Workflow `[KAS] vinhlt - Daily Report - SPE Reverse to Telegram` (n8n cũ, id `kVzMdQtbqo9r0Wo6`, đang chạy) gửi ảnh vào Telegram và GTalk, tách khỏi workflow Pick/Deli/Ca1 để chọn group nhận độc lập.
Bản dựng lại trên KAN8N (`kan8n.thanhgo.com`, project `KAS GHN`): `[KAS] vinhlt - Daily Report - SPE Reverse to Telegram & GTalk`, id `2Fk1kjixSOJETIwC` (clone đủ cả nhánh GTalk). Bản KAN8N chỉ Telegram cũ (`QIeJicCB98YiseHu`) không còn cần.
Chỉ bật một bản: khi bật bản KAN8N phải tắt bản n8n cũ, nếu không tin gửi hai lần.

Cron `15 9 * * *`, múi giờ Asia/Ho_Chi_Minh (phải đặt timezone ở settings workflow, nếu không cron chạy theo giờ máy chủ). Apps Script ghi `reverse` ~09:00-09:15 và `reverse_backlog` ~09:15-09:30,
nên nếu ảnh có "Gán lấy" cũ thì dời cron sang ≥ 09:35 (khuyến nghị ở mục Lịch chạy). Tin nhắn không còn dùng backlog nên chỉ ảnh bị ảnh hưởng:

`Get Snapshot Token` (thử lại 3 lần) → `Tao URL anh` (`report=reverse&table=all`) → `Get Caption` (`/api/snapshot-summary?view=reverse-caption`, dùng chung cho Telegram và GTalk) →
`Fetch Screenshot` (`ws.ahamove.com/pptraas`, viewport 1500, full page, thử lại 3 lần) → gửi ảnh song song tới hai group Telegram và GTalk:

| Node | Đích | Id |
| --- | --- | --- |
| `Send To Telegram` | Telegram "Data Reverse" (test) | `-5306169519` |
| `Send To Telegram Main Group` | Telegram "Shopee Reverse" (main) | `-1004441302281` |
| `GTalk Send Photo` | GTalk group test "Chat chung" của OA Reverse bot KAS | channel `2128374208360480768` |

Nhánh GTalk (qua `mbff.ghn.vn`): `GTalk Image Info` (kích thước ảnh) → `GTalk Prep` → `GTalk Thumbnail` (600×600 PNG) → `GTalk Binaries` →
`GTalk Initiate Upload` → `GTalk Merge Binary` → `GTalk PUT Image` + `GTalk PUT Thumbnail` → `GTalk Wait Uploads` → `GTalk Complete Upload` → `GTalk Send Photo`.
Caption của tin GTalk lấy từ `Get Caption`.

Credential phải tạo tay trên KAN8N (MCP không tạo được nội dung):
- `vinhlt - KAS snapshot secret`: loại **Header Auth** (Name `Authorization`, Value `Bearer <SNAPSHOT_SECRET>`), dùng cho `Get Snapshot Token`.
- `Custom Auth account`: loại **Custom Auth** (JSON header lấy từ credential cùng tên ở n8n cũ), dùng cho `GTalk Initiate Upload`, `GTalk Complete Upload`, `GTalk Send Photo`.
- Telegram: credential `Telegram account` trên KAN8N (n8n cũ dùng `[KAS] Assistant @kaghnbot`); cần kiểm tra đó có phải `@kaghnbot` không.

Lưu ý:
- `GTalk PUT Image` và `GTalk PUT Thumbnail` PUT thẳng lên URL presigned của kho lưu trữ (`*.vstorage.vngcloud.vn`) nên **Authentication phải là None**, chỉ giữ header `Content-Type: image/png`.
  Gắn Custom Auth vào hai node này sẽ bị ngắt kết nối ("The connection was aborted"). URL presigned có hạn, nên khi thử phải chạy lại từ `GTalk Initiate Upload`.
- Caption Telegram giới hạn 1.024 ký tự (xem mục Caption kèm ảnh); GTalk không dùng giới hạn này.
- Chạy lại workflow sau khi Vercel deploy xong thì mới thấy caption mới: workflow luôn gọi endpoint production.
