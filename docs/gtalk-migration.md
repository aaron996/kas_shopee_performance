# Chuyển báo cáo tự động từ Telegram sang GTalk (OA)

Tài liệu API gốc: GHN GTalk API (OA token trong **body** `oaToken = "<OA id>:<OA secret>"`, không có header Authorization).
Production: `https://mbff.ghn.vn`; test: `https://test-api.mbff.ghn.tech`.

## Bảo mật

- Token OA là mật khẩu. Chỉ để trong biến môi trường / credential n8n, không commit, không dán vào chat hay tài liệu.
- Token từng lộ trong ảnh chụp và chat thì phải đổi/reset trước khi chạy thật.

## Code trong repo

| File | Việc |
| --- | --- |
| `server/gtalk/client.js` | Client không phụ thuộc thư viện: `sendText`, `sendPhoto` (initiate → PUT ảnh + thumbnail → complete → send-message, tự `cancel-upload` khi PUT lỗi), `createDirectChannel`. ID luôn là chuỗi (snowflake 64-bit). |
| `server/gtalk/client.test.mjs` | Test bằng fetch giả, chạy trong `npm test`. |
| `server/gtalk/image.js` | Đọc kích thước ảnh và tạo thumbnail ≤ 600×600 (cần `sharp`, nạp khi dùng, không nằm trong dependencies). |
| `scripts/gtalk-send.mjs` | Gửi thử 1 tin text từ máy. |
| `scripts/gtalk-send-photo.mjs` | Gửi thử 1 ảnh + caption từ máy (xem bên dưới). |

Biến môi trường: `GTALK_ENV` (`prod` mặc định hoặc `test`), `GTALK_OA_ID`, `GTALK_OA_SECRET` (hoặc `GTALK_OA_TOKEN="id:secret"`), `GTALK_CHANNEL_ID`.

```bash
GTALK_OA_ID=... GTALK_OA_SECRET=... GTALK_CHANNEL_ID=... node scripts/gtalk-send.mjs
```

Không có `GTALK_CHANNEL_ID` thì đặt `EMPLOYEE_CODE=<mã nhân viên>` để bot tạo kênh riêng và gửi cho người đó.
`channelId` của group là Channel ID trong trang OA → Official Groups (kênh loại *Official Group*, không phải *Broadcast*); OA phải là thành viên/được thêm vào group.

### Gửi thử ảnh từ máy

```powershell
npm i --no-save sharp
$env:GTALK_OA_ID='<OA id>'; $env:GTALK_OA_SECRET='<mật khẩu>'; $env:GTALK_CHANNEL_ID='<channelId>'
$env:IMAGE_PATH='D:\duong-dan\anh.png'; $env:CAPTION='Test ảnh từ bot'
node scripts/gtalk-send-photo.mjs
```

## Đối chiếu node n8n

| Telegram | GTalk |
| --- | --- |
| `sendMessage` (`chat_id`, `parse_mode`) | `POST /api/gtalk/send-message`, `content.text`, `parseMode` = `PLAIN_TEXT`/`MARKDOWN`/`HTML` (cú pháp Markdown khác Telegram, cần thử với "Nhận xét D-1") |
| `sendPhoto` + caption | 3 bước upload rồi `send-message` với `content.attachment.items[].image` và `attachment.caption` |

## Gửi ảnh từ n8n (thay node `Send To Telegram`)

1. `initiate-upload` (HTTP Request): `ChannelId`, `FileName`, `FileSize` (**chuỗi**), `MimeType`, `Metadata` = `{"width":W,"height":H}`, `oaToken`.
2. `PUT {PresignedURL}` với binary ảnh chụp, `Content-Type` đúng MIME (không cần header khác).
3. Thumbnail: node **Edit Image** (resize, giữ tỉ lệ, tối đa 600×600, không phóng to) rồi `PUT {PresignedThumbURL}`.
4. `complete-upload` với `UploadId` → lấy `Id`.
5. `send-message` với `attachment.items[0].image = { fileId: Id, width, height }`, `caption` (nhận xét D-1 hay caption Reverse hiện có), `clientMsgId` duy nhất.

Presigned URL sống khoảng 1 giờ nên chạy liền một mạch. Giới hạn file 100 MB. Chưa kiểm chứng giới hạn độ dài caption của GTalk (Telegram là 1024 ký tự).

## Lộ trình chuyển

1. Gửi thử text vào group test, rồi ảnh SPE Reverse vào group test.
2. Chạy song song node Telegram và node GTalk vài ngày, so sánh ảnh/caption/giờ gửi.
3. Đổi sang group chính, tắt node Telegram, cập nhật `docs/reverse-auto-report.md` và `docs/n8n-snapshot.md`.

Không dùng webhook (`config-channel-processing`) vì báo cáo chỉ gửi một chiều.
