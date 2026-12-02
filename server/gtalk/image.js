// Chuẩn bị ảnh cho GTalk sendPhoto: đọc kích thước và tạo thumbnail vừa 600×600
// (giữ tỉ lệ, không phóng to). Cần `sharp` — chỉ nạp khi dùng, không nằm trong
// dependencies của dự án (cài `npm i --no-save sharp` để chạy script trên máy).

export const GTALK_THUMB_MAX = 600;
const MIME = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

export async function prepareGtalkImage(data, { fileName = 'report', loadSharp = () => import('sharp') } = {}) {
  let sharp;
  try {
    sharp = (await loadSharp()).default;
  } catch {
    throw new Error('Thiếu thư viện sharp để tạo thumbnail: chạy `npm i --no-save sharp`.');
  }
  const { width, height, format } = await sharp(data).metadata();
  const mimeType = MIME[format];
  if (!width || !height || !mimeType) throw new Error(`Không đọc được ảnh hoặc định dạng không hỗ trợ (${format ?? 'không rõ'}).`);
  const thumb = await sharp(data)
    .resize(GTALK_THUMB_MAX, GTALK_THUMB_MAX, { fit: 'inside', withoutEnlargement: true })
    .toBuffer();
  const ext = format === 'jpeg' ? 'jpg' : format;
  return { data, thumb, width, height, mimeType, fileName: /\.\w+$/.test(fileName) ? fileName : `${fileName}.${ext}` };
}
