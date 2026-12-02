// Client GTalk (OA) thuần Node, không phụ thuộc thư viện. Xem docs/gtalk-migration.md.
// Token OA chỉ đọc từ biến môi trường; không bao giờ đưa vào thông báo lỗi.

export const GTALK_BASES = { test: 'https://test-api.mbff.ghn.tech', prod: 'https://mbff.ghn.vn' };

export class GtalkError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'GtalkError';
    Object.assign(this, details);
  }
}

export function readGtalkConfig(env = process.env) {
  const envName = (env.GTALK_ENV || 'prod').trim();
  const baseUrl = GTALK_BASES[envName];
  const oaId = (env.GTALK_OA_ID || '').trim();
  const secret = (env.GTALK_OA_SECRET || '').trim();
  const oaToken = (env.GTALK_OA_TOKEN || '').trim() || (oaId && secret ? `${oaId}:${secret}` : '');
  const missing = [];
  if (!baseUrl) missing.push('GTALK_ENV (test|prod)');
  if (!oaId) missing.push('GTALK_OA_ID');
  if (!oaToken) missing.push('GTALK_OA_TOKEN (hoặc GTALK_OA_SECRET)');
  if (missing.length) throw new GtalkError(`Thiếu cấu hình GTalk: ${missing.join(', ')}.`);
  return { baseUrl, oaId, oaToken };
}

export function createGtalkClient({ baseUrl, oaId, oaToken, fetchImpl = globalThis.fetch }) {
  let lastMsgId = 0;
  // clientMsgId phải duy nhất cho mỗi tin: dùng mili-giây và tăng dần nếu trùng.
  const nextClientMsgId = () => {
    lastMsgId = Math.max(Date.now(), lastMsgId + 1);
    return String(lastMsgId);
  };

  async function call(path, body) {
    const res = await fetchImpl(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, oaToken })
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.errorCode !== 'success') {
      throw new GtalkError(
        `${path} lỗi: HTTP ${res.status}, errorCode=${json.errorCode}, message=${json.error?.errorMessage ?? ''}`,
        { path, status: res.status, errorCode: json.errorCode }
      );
    }
    return json.data ?? {};
  }

  async function put(url, data, contentType) {
    const res = await fetchImpl(url, { method: 'PUT', headers: { 'Content-Type': contentType }, body: data });
    if (!res.ok) throw new GtalkError(`Upload S3 lỗi: HTTP ${res.status}`, { status: res.status });
  }

  function interaction(mentionedUserIds) {
    return mentionedUserIds?.length ? { mentionedUserIds: mentionedUserIds.map(String) } : undefined;
  }

  return {
    // Gửi tin riêng tới nhân viên: trả channelId của kênh trực tiếp OA ↔ nhân viên.
    async createDirectChannel({ employeeCode, userId }) {
      const target = userId
        ? { userId: String(userId) }
        : { identity: { identityChannel: 1, identityId: String(employeeCode) } };
      const data = await call('/api/gtalk/create-server-direct-channel', { oaId, ...target });
      return String(data.channelId);
    },

    async sendText({ channelId, text, parseMode = 'PLAIN_TEXT', mentionedUserIds }) {
      const data = await call('/api/gtalk/send-message', {
        channelId: String(channelId),
        clientMsgId: nextClientMsgId(),
        content: { text, parseMode },
        interaction: interaction(mentionedUserIds)
      });
      return data.globalMsgId;
    },

    // image: { data, thumb, width, height, fileName, mimeType } (data/thumb là Buffer/Uint8Array,
    // thumb phải vừa trong 600×600). Lỗi upload thì huỷ phiên upload rồi ném lỗi.
    async sendPhoto({ channelId, image, caption, mentionedUserIds }) {
      const { data, thumb, width, height, fileName = 'report.png', mimeType = 'image/png' } = image;
      const upload = await call('/api/gtalk/initiate-upload', {
        ChannelId: String(channelId),
        FileName: fileName,
        FileSize: String(data.byteLength ?? data.length),
        MimeType: mimeType,
        Metadata: JSON.stringify({ width, height })
      });
      try {
        await put(upload.PresignedURL, data, mimeType);
        await put(upload.PresignedThumbURL, thumb, mimeType);
      } catch (error) {
        await call('/api/gtalk/cancel-upload', { UploadId: upload.UploadId }).catch(() => {});
        throw error;
      }
      const file = await call('/api/gtalk/complete-upload', { UploadId: upload.UploadId });
      const msg = await call('/api/gtalk/send-message', {
        channelId: String(channelId),
        clientMsgId: nextClientMsgId(),
        content: { attachment: { ...(caption ? { caption } : {}), items: [{ image: { fileId: String(file.Id), width, height } }] } },
        interaction: interaction(mentionedUserIds)
      });
      return msg.globalMsgId;
    }
  };
}
