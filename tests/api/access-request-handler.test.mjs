import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccessRequestHandler, buildAccessRequestMail } from '../../server/access-request/handler.js';
import { createSnapshotTokenOrMcpHandler } from '../../api/snapshot-token.js';

function response() {
  return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = JSON.parse(body); this.writableEnded = true; } };
}
const config = { supabaseUrl: 'https://x.supabase.co', supabaseServiceRoleKey: 'k', resendApiKey: 'r', mailFrom: 'a@b.c', notifyOverride: [], appUrl: 'https://app.test' };
function setup({ rpcResult, cfg = config, sendMail } = {}) {
  const calls = [], mails = [];
  const client = { rpc: async (name, params) => { calls.push([name, params]); if (name === 'submit_app_access_request') return { data: rpcResult, error: null };
    if (name === 'app_access_request_recipients') return { data: ['dev@ghn.vn'], error: null }; return { data: null, error: null }; } };
  const handler = createAccessRequestHandler({ readConfig: () => cfg, createServiceClient: () => client, sendMail: sendMail ?? (async mail => { mails.push(mail); }) });
  return { handler, calls, mails };
}
const post = (handler, body) => { const res = response(); return handler({ method: 'POST', body }, res).then(() => res); };

test('stores the request, mails Devs and marks it notified', async () => {
  const { handler, calls, mails } = setup({ rpcResult: { status: 'created', id: 7, notify: true } });
  const res = await post(handler, { email: ' Foo@GHN.vn ', name: 'A\nB', reason: '<b>x</b>' });
  assert.deepEqual(res.body, { status: 'created', notified: true });
  assert.deepEqual(calls[0], ['submit_app_access_request', { p_email: 'foo@ghn.vn', p_name: 'A B', p_reason: '<b>x</b>' }]);
  assert.deepEqual(mails[0].to, ['dev@ghn.vn']);
  assert.ok(mails[0].html.includes('&lt;b&gt;x&lt;/b&gt;') && !mails[0].html.includes('<b>x</b>'));
  assert.ok(!mails[0].subject.includes('foo'));
  assert.deepEqual(calls.at(-1), ['mark_app_access_request_notified', { p_id: 7 }]);
});

test('a repeat inside the mail cooldown saves without mailing', async () => {
  const { handler, mails } = setup({ rpcResult: { status: 'repeat', id: 7, notify: false } });
  assert.deepEqual((await post(handler, { email: 'foo@ghn.vn' })).body, { status: 'repeat', notified: false });
  assert.equal(mails.length, 0);
});

test('mail failure or missing mail config still records the request', async () => {
  const failing = setup({ rpcResult: { status: 'created', id: 1, notify: true }, sendMail: async () => { throw new Error('boom'); } });
  assert.deepEqual((await post(failing.handler, { email: 'foo@ghn.vn' })).body, { status: 'created', notified: false });
  assert.ok(!failing.calls.some(([n]) => n === 'mark_app_access_request_notified'));
  const noMail = setup({ rpcResult: { status: 'created', id: 1, notify: true }, cfg: { ...config, resendApiKey: '' } });
  assert.deepEqual((await post(noMail.handler, { email: 'foo@ghn.vn' })).body, { status: 'created', notified: false });
});

test('rejects bad methods, bad emails, throttling; honeypot does nothing; already allowed sends no mail', async () => {
  const { handler, calls, mails } = setup({ rpcResult: { status: 'already_allowed', notify: false } });
  const get = response(); await handler({ method: 'GET' }, get); assert.equal(get.statusCode, 405);
  const bad = await post(handler, { email: 'nope' }); assert.equal(bad.statusCode, 400);
  const bot = await post(handler, { email: 'foo@ghn.vn', website: 'http://spam' }); assert.equal(bot.statusCode, 200);
  assert.equal(calls.length, 0);
  assert.equal((await post(handler, { email: 'foo@ghn.vn' })).body.status, 'already_allowed');
  assert.equal(mails.length, 0);
  const throttled = await post(setup({ rpcResult: { status: 'throttled' } }).handler, { email: 'foo@ghn.vn' });
  assert.equal(throttled.statusCode, 429);
});

test('is routed from /api/access-request through the shared function slot', async () => {
  let hit = false;
  const handler = createSnapshotTokenOrMcpHandler({ accessRequest: () => { hit = true; }, mcp: () => {}, oauth: {} });
  handler({ url: '/api/snapshot-token?__route=access-request', method: 'POST', headers: {} }, response());
  assert.equal(hit, true);
  assert.ok(buildAccessRequestMail({ email: 'a@b.c', appUrl: '' }).text.includes('a@b.c'));
});
