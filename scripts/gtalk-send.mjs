// Gửi thử một tin text qua OA GTalk. Mặc định môi trường prod.
//   GTALK_OA_ID=... GTALK_OA_SECRET=... GTALK_CHANNEL_ID=... node scripts/gtalk-send.mjs
// Hoặc gửi tin riêng cho nhân viên: thay GTALK_CHANNEL_ID bằng EMPLOYEE_CODE=<mã nhân viên>.
// Token đọc từ biến môi trường (GTALK_OA_TOKEN="id:secret" cũng được), không ghi vào file.
import { createGtalkClient, readGtalkConfig } from '../server/gtalk/client.js';

const env = process.env;
try {
  const client = createGtalkClient(readGtalkConfig(env));
  if (!env.GTALK_CHANNEL_ID && !env.EMPLOYEE_CODE) throw new Error('Thiếu GTALK_CHANNEL_ID (hoặc EMPLOYEE_CODE).');
  const channelId = env.GTALK_CHANNEL_ID || await client.createDirectChannel({ employeeCode: env.EMPLOYEE_CODE });
  console.log('channelId:', channelId);
  const id = await client.sendText({ channelId, text: env.MESSAGE || 'Test bot GTalk (KAS).' });
  console.log('Đã gửi. globalMsgId:', id);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
