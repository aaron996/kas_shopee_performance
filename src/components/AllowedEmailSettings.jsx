import { useCallback, useEffect, useState } from 'react';
import { Check, RefreshCw, Trash2, UserPlus, X } from 'lucide-react';
import { supabase } from '../utils/supabaseClient';
import LoadingScreen from './LoadingScreen';

const ERRORS = {
  ALLOWLIST_FORBIDDEN: 'Chỉ Dev được quản lý danh sách. Hãy tải lại phiên đăng nhập.',
  ALLOWLIST_DEV_PROTECTED: 'Không thể xóa tài khoản Dev. Hãy hạ role ở mục Phân quyền trước.',
  ALLOWLIST_EMAIL_INVALID: 'Email không hợp lệ.',
  ALLOWLIST_SELF_REMOVAL: 'Bạn không thể tự xóa email của mình khỏi danh sách.',
  ALLOWLIST_NOT_FOUND: 'Email này không còn trong danh sách. Hãy tải lại.',
  ACCESS_REQUEST_FORBIDDEN: 'Chỉ Dev được duyệt yêu cầu. Hãy tải lại phiên đăng nhập.',
  ACCESS_REQUEST_NOT_FOUND: 'Không tìm thấy yêu cầu này. Hãy tải lại.',
  ACCESS_REQUEST_RESOLVED: 'Yêu cầu này đã được xử lý trước đó. Hãy tải lại.'
};
const formatTime = value => { try { return new Date(value).toLocaleString('vi-VN'); } catch { return '—'; } };
function errorMessage(error) {
  return Object.entries(ERRORS).find(([code]) => error?.message?.includes(code))?.[1] || 'Không thể cập nhật danh sách. Vui lòng thử lại.';
}

export default function AllowedEmailSettings() {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [requests, setRequests] = useState([]);
  const [requestsLoading, setRequestsLoading] = useState(true);
  const [requestsError, setRequestsError] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [email, setEmail] = useState('');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data, error: rpcError } = await supabase.rpc('dev_list_allowed_emails');
      if (rpcError) throw rpcError;
      setItems(Array.isArray(data) ? data : []);
    } catch (err) {
      setItems([]);
      setError(errorMessage(err));
    } finally { setLoading(false); }
  }, []);
  const loadRequests = useCallback(async () => {
    setRequestsLoading(true);
    setRequestsError('');
    try {
      const { data, error: rpcError } = await supabase.rpc('dev_list_access_requests');
      if (rpcError) throw rpcError;
      setRequests(Array.isArray(data) ? data : []);
    } catch (err) {
      setRequestsError(errorMessage(err).replace('cập nhật danh sách', 'tải yêu cầu chờ duyệt'));
    } finally { setRequestsLoading(false); }
  }, []);
  useEffect(() => { void load(); void loadRequests(); }, [load, loadRequests]);

  const mutate = async (run, successText) => {
    if (busy) return false;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { error: rpcError } = await run();
      if (rpcError) throw rpcError;
      setNotice(successText);
      await Promise.all([load(), loadRequests()]);
      return true;
    } catch (err) { setError(errorMessage(err)); return false; }
    finally { setBusy(false); }
  };

  const add = async event => {
    event.preventDefault();
    const clean = email.trim().toLowerCase();
    if (!clean) return;
    const ok = await mutate(() => supabase.rpc('dev_add_allowed_email', { p_email: clean, p_note: note.trim() || null }), `Đã thêm ${clean}. Người này có thể đăng nhập ngay.`);
    if (ok) { setEmail(''); setNote(''); }
  };
  const remove = item => {
    if (!window.confirm(`Xóa ${item.email} khỏi danh sách? Phiên đang mở sẽ bị đăng xuất trong vòng 1 phút.`)) return;
    void mutate(() => supabase.rpc('dev_remove_allowed_email', { p_email: item.email }), `Đã xóa ${item.email}.`);
  };

  const resolve = (item, approve) => {
    if (!approve && !window.confirm(`Từ chối yêu cầu của ${item.email}?`)) return;
    void mutate(() => supabase.rpc('dev_resolve_access_request', { p_id: item.id, p_approve: approve }),
      approve ? `Đã duyệt ${item.email}. Người này có thể đăng nhập ngay.` : `Đã từ chối ${item.email}.`);
  };
  const pending = requests.filter(item => item.status === 'pending');
  const resolved = requests.filter(item => item.status !== 'pending');

  return <section className="role-settings" aria-labelledby="allowlist-title">
    <h2 id="allowlist-title">Email được phép truy cập</h2>
    <p>Chỉ email có trong danh sách này mới vào được app, kể cả email @ghn.vn. Người được thêm vẫn phải đăng nhập bằng Google hoặc link OTP; sau đó bạn gán role ở mục Phân quyền.</p>
    <form className="role-settings-toolbar" onSubmit={add}>
      <input type="email" aria-label="Email cần thêm" placeholder="ten@ghn.vn" value={email} disabled={busy} onChange={event => setEmail(event.target.value)} required />
      <input type="text" aria-label="Ghi chú" placeholder="Ghi chú (không bắt buộc)" value={note} maxLength={120} disabled={busy} onChange={event => setNote(event.target.value)} />
      <button type="submit" className="btn-secondary" disabled={busy || !email.trim()}><UserPlus size={16} /> Thêm</button>
      <button type="button" className="btn-secondary" onClick={() => { void load(); void loadRequests(); }} disabled={loading || requestsLoading || busy}><RefreshCw size={16} /> Tải lại</button>
    </form>
    <h3 id="access-requests-title">Yêu cầu chờ duyệt{!requestsLoading && !requestsError ? ` (${pending.length})` : ''}</h3>
    {requestsError && <p role="alert" className="role-settings-error">{requestsError} <button type="button" className="btn-secondary" onClick={loadRequests}>Thử lại</button></p>}
    {requestsLoading ? <LoadingScreen variant="block" /> : !requestsError && <>
      {pending.length === 0 ? <p>Không có yêu cầu nào đang chờ duyệt.</p> : <div className="role-settings-table"><table aria-labelledby="access-requests-title"><thead><tr><th>Email</th><th>Họ tên</th><th>Lý do</th><th>Gửi lúc</th><th>Thao tác</th></tr></thead><tbody>
        {pending.map(item => <tr key={item.id}>
          <td>{item.email}{item.request_count > 1 ? ` (gửi ${item.request_count} lần)` : ''}</td><td>{item.full_name || '—'}</td><td>{item.reason || '—'}</td><td>{formatTime(item.last_requested_at)}</td>
          <td><button type="button" className="btn-secondary" disabled={busy} onClick={() => resolve(item, true)}><Check size={16} /> Duyệt</button> <button type="button" className="btn-secondary" disabled={busy} onClick={() => resolve(item, false)}><X size={16} /> Từ chối</button></td>
        </tr>)}
      </tbody></table></div>}
      {resolved.length > 0 && <details><summary>Đã xử lý gần đây ({resolved.length})</summary><ul>
        {resolved.map(item => <li key={item.id}>{item.email} — {item.status === 'approved' ? 'đã duyệt' : 'đã từ chối'}{item.resolved_by_email ? ` bởi ${item.resolved_by_email}` : ''}, {formatTime(item.resolved_at)}</li>)}
      </ul></details>}
    </>}
    {error && <p role="alert" className="role-settings-error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {loading ? <LoadingScreen variant="block" /> : <>
      <div className="role-settings-table"><table><thead><tr><th>Email</th><th>Ghi chú</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>
        {items.map(item => <tr key={item.email}>
          <td>{item.email}</td><td>{item.note || '—'}</td><td>{item.signed_in ? 'Đã có tài khoản' : 'Chưa đăng nhập lần nào'}</td>
          <td><button type="button" className="btn-secondary" disabled={busy} onClick={() => remove(item)}><Trash2 size={16} /> Xóa</button></td>
        </tr>)}
      </tbody></table></div>
      {items.length === 0 && <p>Danh sách đang trống: không ai vào được app.</p>}
    </>}
  </section>;
}
