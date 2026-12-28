# Bảng thu gọn (migration `20261228090000_kas_compact_tables.sql`)

Để database nằm trong 500 MB, 8 bảng lịch sử và chi tiết (`kas_{pick,deli,fd,reverse}_{history,detail}`) đổi cách lưu:

- `kas_dim`: mỗi tổ hợp (vùng, kho, hub, loại hub, client, tỉnh, lane) một dòng.
- `<tên bảng>_f`: ngày, `dim_id`, số đếm `integer`, `synced_at`; khoá chính `(report_date, dim_id)`.
- View mang tên bảng cũ, cùng cột. RPC đọc, API và Apps Script không đổi. `id` trong view suy ra từ ngày và `dim_id`.

Ghi qua RPC như cũ (view không ghi trực tiếp được). Số đếm lẻ bị từ chối. Trigger tuần/tháng gắn trên `kas_*_history_f`.
Retention: history (gồm Reverse) và chi tiết 90 ngày; backlog Reverse và log pg_cron 14 ngày (`prune_kas_ops`).

Đo trên Postgres 16 với dữ liệu giả cỡ 90 ngày: 8 bảng số liệu và `kas_dim` chiếm khoảng 206 MB.

Migration chạy trong một transaction, dùng được cho cả project rỗng lẫn đang có dữ liệu. Chưa áp lên project nào.
Đổi app sang project mới: `node scripts/switch-supabase-project.mjs <ref> <anon key>`.
