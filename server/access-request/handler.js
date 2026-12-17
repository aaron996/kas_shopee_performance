import { createClient } from '@supabase/supabase-js';
import { sendJson } from '../chat/sse.js';
import { normalizeEmail } from '../../src/utils/authPolicy.js';

// POST /api/access-request  { email, name?, reason?, website? }
// Public (the caller cannot sign in yet). Stores a pending request through the
// service-role-only RPC and e-mails the Dev(s) so they can approve it in-app.
// The request is saved even when the mail cannot be sent; Devs still see it in
// "Email được phép truy cập". `website` is a honeypot field.

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/;

export function readAccessRequestConfig(env = process.env) {
  const list = value => String(value || '').split(',').map(normalizeEmail).filter(Boolean);
  return {
    supabaseUrl: env.SUPABASE_URL?.trim() || env.VITE_SUPABASE_URL?.trim(),
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY?.trim(),
    resendApiKey: env.RESEND_API_KEY?.trim(),
    mailFrom: env.ACCESS_REQUEST_MAIL_FROM?.trim(),
    notifyOverride: list(env.ACCESS_REQUEST_NOTIFY_TO),
    appUrl: (env.APP_BASE_URL?.trim() || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL.trim()}` : '')).replace(/\/+$/, '')
  };
}

function createServiceClient(config) {
  return createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const clean = (value, max) => (typeof value === 'string' ? value.replace(/\p{Cc}+/gu, ' ').trim().slice(0, max) : '');

export function buildAccessRequestMail({ email, name, reason, appUrl }) {
  const rows = [['Email', email], ['Họ tên', name || '—'], ['Lý do', reason || '—']];
  const link = appUrl ? `${appUrl}/` : '';
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937">
<p><strong>Có yêu cầu cấp quyền truy cập Hệ Thống Báo Cáo Điều Hành.</strong></p>
<table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="color:#6b7280">${k}</td><td>${escapeHtml(v)}</td></tr>`).join('')}</table>
<p style="color:#6b7280">Email và thông tin trên do người gửi tự nhập, chưa được xác minh. Hãy kiểm tra trước khi duyệt.</p>
${link ? `<p>Duyệt tại: Dev &rarr; <em>Email được phép truy cập</em> &rarr; <em>Yêu cầu chờ duyệt</em>.<br><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>` : '<p>Duyệt tại: Dev → Email được phép truy cập → Yêu cầu chờ duyệt.</p>'}
</div>`;
  const text = `Có yêu cầu cấp quyền truy cập Hệ Thống Báo Cáo Điều Hành.\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nThông tin do người gửi tự nhập, chưa được xác minh.\nDuyệt tại: Dev > Email được phép truy cập > Yêu cầu chờ duyệt.${link ? `\n${link}` : ''}`;
  // The subject carries no user input, so it cannot be used to inject headers or phishing text.
  return { subject: 'Yêu cầu cấp quyền truy cập báo cáo điều hành', html, text };
}

export async function sendViaResend({ apiKey, from, to, subject, html, text, fetchImpl = fetch }) {
  const response = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to, subject, html, text }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error(`MAIL_PROVIDER_${response.status}`);
}

function parseBody(req) {
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

export function createAccessRequestHandler(dependencies = {}) {
  const readConfig = dependencies.readConfig ?? readAccessRequestConfig;
  const createClientFor = dependencies.createServiceClient ?? createServiceClient;
  const sendMail = dependencies.sendMail ?? sendViaResend;

  return async function handler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: { code: 'ACCESS_REQUEST_METHOD', message: 'Chỉ hỗ trợ POST.' } });
      return;
    }
    const body = parseBody(req);
    const email = normalizeEmail(body?.email);
    if (!body || !EMAIL_PATTERN.test(email) || email.length > 254) {
      sendJson(res, 400, { error: { code: 'ACCESS_REQUEST_EMAIL_INVALID', message: 'Email không hợp lệ.' } });
      return;
    }
    // Honeypot: bots fill hidden fields. Answer like a success and do nothing.
    if (body.website) { sendJson(res, 200, { status: 'created', notified: false }); return; }

    const config = readConfig();
    if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
      sendJson(res, 503, { error: { code: 'ACCESS_REQUEST_CONFIG_MISSING', message: 'Chưa thể gửi yêu cầu. Vui lòng liên hệ Dev trực tiếp.' } });
      return;
    }
    const name = clean(body.name, 120);
    const reason = clean(body.reason, 500);
    const client = createClientFor(config);

    let result;
    try {
      const { data, error } = await client.rpc('submit_app_access_request', { p_email: email, p_name: name || null, p_reason: reason || null });
      if (error) throw error;
      result = data;
    } catch {
      sendJson(res, 503, { error: { code: 'ACCESS_REQUEST_UNAVAILABLE', message: 'Không gửi được yêu cầu. Vui lòng thử lại sau.' } });
      return;
    }
    if (result?.status === 'already_allowed') { sendJson(res, 200, { status: 'already_allowed', notified: false }); return; }
    if (result?.status === 'throttled') {
      sendJson(res, 429, { error: { code: 'ACCESS_REQUEST_THROTTLED', message: 'Đang có quá nhiều yêu cầu. Vui lòng thử lại sau hoặc liên hệ Dev trực tiếp.' } });
      return;
    }

    let notified = false;
    if (result?.notify && config.resendApiKey && config.mailFrom) {
      try {
        let to = config.notifyOverride;
        if (!to.length) {
          const { data, error } = await client.rpc('app_access_request_recipients');
          if (error) throw error;
          to = Array.isArray(data) ? data : [];
        }
        if (to.length) {
          await sendMail({ apiKey: config.resendApiKey, from: config.mailFrom, to, ...buildAccessRequestMail({ email, name, reason, appUrl: config.appUrl }) });
          notified = true;
          await client.rpc('mark_app_access_request_notified', { p_id: result.id });
        }
      } catch {
        // Saved but not mailed: the pending list in the Dev panel is the fallback.
      }
    }
    // Same shape whether or not the mail went out; the user is told it was recorded.
    sendJson(res, 200, { status: result?.status === 'repeat' ? 'repeat' : 'created', notified });
  };
}

export default createAccessRequestHandler();
