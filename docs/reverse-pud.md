# PUD của SPE Reverse

**PUD = `SUM(pud) / SUM(mau_pu) × 100%`**, tính theo **ngày hẹn lấy** (`loaddate_final`), cùng mẫu `mau_pu` với 1st Pickup/OPR. Chưa gán target.
Nguồn là `docs/sql/pick_reverse_14d.sql` (datajob `data_job_daily_reverse`, sync hằng ngày D-14..D-1):

- `mau_pu` = số đơn **mới** của ngày d (ngày hẹn lấy = d).
- `pud` = số đơn mới của ngày d đã lấy thành công tính tới hết **D-1** (`pick_date <= win_end`, không phụ thuộc giờ chạy datajob), bất kể lấy vào ngày nào.
  Không tính đơn tồn từ các ngày trước nên **`pud <= mau_pu`**, tỷ lệ không vượt 100%, và `mau_pu - pud` là số đơn của ngày d chưa lấy thành công
  (gồm cả đơn bị huỷ sau ngày d, vì vẫn nằm trong `mau_pu`).
- `ontime_pu_opr` chỉ tính đơn lấy tới hết ngày d (`pick_date <= d`), nên PUD >= OPR: ngày D-1 hai số bằng nhau, từ D-2 trở đi PUD cao hơn do đơn lấy bù.
- `mau_pud` = `COUNT(*)` của pool (đơn tồn + đơn mới), chỉ dùng cho tab Backlog, **không** dùng làm mẫu PUD.

**Độ chín của ngày:** vì `pud` tính tới hết D-1, ngày càng gần hiện tại càng có ít thời gian để đơn được lấy bù, nên PUD của D-1 (= OPR) và vài ngày gần nhất thấp hơn giá trị cuối cùng
(06/12: 36,4%, 05/12: 56,0%, 04/12: 67,5%, trong khi các ngày đã chín cuối tháng 11 khoảng 72-75%). So kỳ này với kỳ trước (WTD, MTD) mà không tính đến điều này sẽ thấy "giảm" dù hiệu suất không đổi.
Hàng ngày datajob ghi đè D-14..D-1 nên số của một ngày tăng dần tới khi ra khỏi cửa sổ 14 ngày; sau đó chỉ còn giá trị cuối.

Kiểm tra 07/12/2026 trên `kas_reverse_history` (SPE Reverse, 09/08-06/12, 120 ngày): không có dòng nào `pud > mau_pu`.
Các ngày 01/10-12/11 được backfill lại ngày 30/11. Các ngày 09/08-30/09 vẫn từ lần sync 19/10 (chưa rõ cùng định nghĩa hay không).

Lịch sử định nghĩa (chỉ để tra cứu): ban đầu `SUM(pud) / SUM(mau_pud)` với mẫu riêng ở cột J của tab `reverse`; 12/11 (#265) đổi sang `mau_pu`;
27/11 (team KA) tính theo ngày hẹn lấy, `pud` lúc đó là số đơn của cả pool đã lấy tới hết ngày d (nên từng có dòng `pud > mau_pu`: 11/11 có 268/1.275 dòng); sau đó đổi thành định nghĩa hiện tại ở trên.

## Luồng dữ liệu

- File Apps Script `reverse-history-sync.gs`: `REVERSE_COLUMNS` nhận cả `pud` và `mau_pud` theo tên header, không theo vị trí.
- Migration `20261102035351_reverse_pud_denominator.sql` thêm cột nullable `mau_pud` vào `public.kas_reverse_history` và mở rộng hàm replace cùng ba RPC compact theo ngày/tuần/export. Bảng không partition (đã kiểm tra catalog live); cửa sổ ngày dùng `report_date`.
- Bảng và quyền truy cập giữ nguyên: bảng chỉ service role, các RPC đọc cho authenticated/service role. Không mở thêm quyền anon.
- Luồng hiện tại upsert D-14..D-1 trong một transaction: khóa mới được thêm, khóa trùng được cập nhật số mới, dòng không còn trên sheet vẫn được giữ. Chạy lại dữ liệu không đổi không ghi lại timestamp. Không tạo lại hay đổi lịch trigger.
- Migration `20261102043310_reverse_history_upsert.sql` bổ sung `upsert_kas_reverse_history`; tên RPC cũ `replace_kas_reverse_history` chuyển tiếp sang cùng hàm upsert để script đã triển khai cũng không còn xóa cửa sổ dữ liệu. Writer thiếu khóa `mau_pud` vẫn bị chặn nếu có nguy cơ xóa mẫu đã biết.

## App

Chọn **SPE Reverse → Chi tiết Vùng/Hub → PUD**, cạnh 1st Pickup/OPR.
Ngày mặc định dùng dữ liệu Reverse đã tải; ngày tùy chọn và tuần dùng RPC lịch sử.
Các bảng cộng tử/mẫu theo Toàn quốc → Miền → Vùng → Hub và hiển thị mẫu PUD ở cột volume.
Ở chế độ ngày mặc định, PUD dùng cùng renderer với 1st Pickup/OPR: toolbar, Copy ảnh,
cột nhóm tuần, D-1/WTD, hàng cố định, mở rộng Hub và animation dùng chung. Volume là mẫu PUD.
Các cột benchmark chưa có nguồn hiển thị dấu –. Ngày tùy chọn/tuần vẫn dùng bảng lịch sử chung của các KPI.
PUD không xuất hiện cho SPB/SPE. Overview và BXH chưa bổ sung KPI PUD.

Mẫu bằng 0 hoặc thiếu tử/mẫu hiển thị dấu **–**. Nếu một nhóm ngày/tuần chứa dòng thiếu mẫu,
cả tỷ lệ tổng hợp của nhóm đó hiển thị **–**, tránh lấy tỷ lệ trên phần mẫu đã biết.
Lịch sử trước 19/10/2026 chưa được backfill mẫu mới. Không suy mẫu từ `mau_pu` hay điền 0.
Query mẫu Reverse cũ trong `docs/sql` chưa có `mau_pud`; không dùng chúng để ghi đè nguồn PUD mới.

Dòng Reverse trống vùng được giữ trong tổng toàn quốc khi chọn tất cả vùng, nằm dưới
**Miền Khác / Chưa rõ vùng**. Chọn vùng cụ thể sẽ loại các dòng chưa rõ vùng; không tự đoán vùng theo tên hub.

Nguồn Reverse có trạng thái loading/error/retry độc lập. Refresh giữ dữ liệu đã có.
Export mở trên tab PUD mặc định chọn PUD; CSV ghi tỷ lệ thiếu mẫu là **–**.
Mở hộp thoại hoặc đổi bộ lọc không gọi DB. Chỉ khi tải CSV mới đọc lịch sử nếu cần,
và tải lần lượt các dataset đã chọn.

## Kiểm tra và vận hành ngày 02/11/2026

- Đã áp dụng migration trên project `iyjsihwgnzcytbojvoom`.
- Đã lưu mapping mới trong file Reverse của project Apps Script `auto` và chạy `syncReverseHistory()` thành công.
- Cửa sổ 19/10–01/11: 16.269 dòng, tất cả có `mau_pud`; tổng `pud` 46.847, tổng mẫu 196.246.
  Có 1.864 dòng `mau_pu = 0` nhưng `mau_pud > 0` và 629 dòng thiếu vùng.
- Ngày 01/11, trước bộ lọc: 1.215 dòng, PUD 2.840 / 18.126 = 15,6681%; UI làm tròn 15,7%.
- Local UI dùng dữ liệu RPC thật ngày 01/11; CSV PUD đã tải qua iab. Browser QA chỉ dùng iab.
- Kiểm tra chính: `npm test`, `npm run test:loading`, `npm run build`,
  `node --test scripts/apps-script/reverse-history-sync.test.mjs`.
- Backend additive tương thích app cũ. Bản app mới cần được merge/deploy trước khi tab PUD xuất hiện trên production.

## Thay đổi luồng ghi ngày 02/11/2026

Theo yêu cầu mới, Reverse dùng upsert thay cho replace cửa sổ. Khóa là
`(report_date, region, hub, hub_type, client_name)`; NULL trong khóa được đối chiếu bằng unique constraint `NULLS NOT DISTINCT`.
Các số `mau_pu`, `ontime_pu_1st`, `ontime_pu_opr`, `pud`, `mau_pud` được ghi đè từ nguồn khi thay đổi.
Không cộng dồn các số của dòng trùng và không xóa dòng vắng mặt trong lần đồng bộ mới.

Các mô tả replace và số dòng xóa ở phần kiểm tra trước đó là kết quả của lần chạy trước khi đổi luồng.
Mã script trong repo gọi RPC upsert mới. Script đang triển khai vẫn có thể gọi tên RPC cũ;
wrapper ở database đảm bảo hành vi upsert cho cả hai tên.

## Chatbot trong app và MCP
`metric = 'pud'` có trong `get_metric_summary`, `get_latest_metric_summary`, `get_metric_trend`, `get_metric_change_drivers`, chỉ cho client SPE Reverse (client khác báo "PUD chỉ có cho client SPE Reverse", không đọc DB). Công thức theo dashboard: `sum(pud) / sum(mau_pu) × 100`, chưa có target, `pud <= mau_pu` nên không vượt 100%. Đọc từ `kas_reverse_history` qua `get_kas_daily_range_compact` (`server/chat/reverse-data.js`). Lọc/nhóm theo Tỉnh thành hoặc Lane chưa hỗ trợ cho PUD (RPC `get_kas_detail_summary` chưa trả cột `pud`). Test: `server/chat/pud-metric.test.mjs`.
