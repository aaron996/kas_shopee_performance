// Gửi thử một ảnh (kèm caption) qua OA GTalk. Mặc định môi trường prod.
//   npm i --no-save sharp      (một lần, để tạo thumbnail)
//   GTALK_OA_ID=... GTALK_OA_SECRET=... GTALK_CHANNEL_ID=... IMAGE_PATH=report.png CAPTION="..." node scripts/gtalk-send-photo.mjs
// Token đọc từ biến môi trường, không ghi vào file.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createGtalkClient, readGtalkConfig } from '../server/gtalk/client.js';
import { prepareGtalkImage } from '../server/gtalk/image.js';

const env = process.env;
try {
  if (!env.GTALK_CHANNEL_ID) throw new Error('Thiếu GTALK_CHANNEL_ID.');
  if (!env.IMAGE_PATH) throw new Error('Thiếu IMAGE_PATH (đường dẫn file ảnh png/jpg).');
  const client = createGtalkClient(readGtalkConfig(env));
  const image = await prepareGtalkImage(await readFile(env.IMAGE_PATH), { fileName: basename(env.IMAGE_PATH) });
  console.log(`Ảnh ${image.width}x${image.height} ${image.mimeType}, ${image.data.length} byte, thumbnail ${image.thumb.length} byte`);
  const id = await client.sendPhoto({ channelId: env.GTALK_CHANNEL_ID, image, caption: env.CAPTION || undefined });
  console.log('Đã gửi. globalMsgId:', id);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
