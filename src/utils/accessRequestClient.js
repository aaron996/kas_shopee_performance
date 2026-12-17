// Asks Dev for access. Public endpoint: the caller is not signed in yet.
export async function submitAccessRequest({ email, name, reason, website }, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl('/api/access-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, name, reason, website })
    });
  } catch {
    throw new Error('Không kết nối được máy chủ. Vui lòng thử lại.');
  }
  let payload = null;
  try { payload = await response.json(); } catch { /* non-JSON error page */ }
  if (!response.ok) throw new Error(payload?.error?.message || 'Không gửi được yêu cầu. Vui lòng thử lại sau.');
  return payload; // { status: 'created' | 'repeat' | 'already_allowed', notified }
}
