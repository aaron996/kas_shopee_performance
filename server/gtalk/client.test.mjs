import test from 'node:test';
import assert from 'node:assert/strict';
import { createGtalkClient, readGtalkConfig, GtalkError } from './client.js';

const ok = data => ({ ok: true, status: 200, json: async () => ({ data, errorCode: 'success', error: {} }) });

function makeFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ url, method: init.method, body, headers: init.headers });
    const key = url.replace(/^https:\/\/[^/]+/, '');
    const handler = handlers[key] ?? handlers[url];
    if (!handler) throw new Error(`unexpected ${url}`);
    return handler(body);
  };
  return { calls, fetchImpl };
}

const config = { baseUrl: 'https://mbff.ghn.vn', oaId: '1', oaToken: '1:secret' };

test('readGtalkConfig defaults to prod, builds token and lists missing vars', () => {
  const cfg = readGtalkConfig({ GTALK_OA_ID: '12', GTALK_OA_SECRET: 'abc' });
  assert.deepEqual(cfg, { baseUrl: 'https://mbff.ghn.vn', oaId: '12', oaToken: '12:abc' });
  assert.throws(() => readGtalkConfig({}), /GTALK_OA_ID.*GTALK_OA_TOKEN/);
  assert.throws(() => readGtalkConfig({ GTALK_ENV: 'x', GTALK_OA_ID: '1', GTALK_OA_TOKEN: 'a:b' }), /GTALK_ENV/);
});

test('sendText keeps ids as strings, sends token in body and unique clientMsgId', async () => {
  const { calls, fetchImpl } = makeFetch({ '/api/gtalk/send-message': () => ok({ globalMsgId: '99' }) });
  const client = createGtalkClient({ ...config, fetchImpl });
  const id = await client.sendText({ channelId: 2127706507761811458n, text: 'hi', mentionedUserIds: [1942438010055499776n] });
  await client.sendText({ channelId: '2127706507761811458', text: 'again' });
  assert.equal(id, '99');
  assert.equal(calls[0].body.channelId, '2127706507761811458');
  assert.equal(calls[0].body.oaToken, '1:secret');
  assert.deepEqual(calls[0].body.interaction, { mentionedUserIds: ['1942438010055499776'] });
  assert.equal(calls[1].body.interaction, undefined);
  assert.notEqual(calls[0].body.clientMsgId, calls[1].body.clientMsgId);
});

test('API error is reported without leaking the token', async () => {
  const { fetchImpl } = makeFetch({
    '/api/gtalk/send-message': () => ({ ok: true, status: 200, json: async () => ({ data: null, errorCode: 'unauthorized', error: { errorMessage: 'Invalid oaToken' } }) })
  });
  const client = createGtalkClient({ ...config, fetchImpl });
  await assert.rejects(client.sendText({ channelId: '1', text: 'x' }), error => {
    assert.ok(error instanceof GtalkError);
    assert.match(error.message, /unauthorized.*Invalid oaToken/);
    assert.ok(!error.message.includes('secret'));
    return true;
  });
});

test('sendPhoto runs initiate → PUT original + thumb → complete → send-message', async () => {
  const { calls, fetchImpl } = makeFetch({
    '/api/gtalk/initiate-upload': () => ok({ PresignedURL: 'https://s3/orig', PresignedThumbURL: 'https://s3/thumb', UploadId: 'u1' }),
    'https://s3/orig': () => ({ ok: true, status: 200 }),
    'https://s3/thumb': () => ({ ok: true, status: 200 }),
    '/api/gtalk/complete-upload': () => ok({ Id: '555' }),
    '/api/gtalk/send-message': () => ok({ globalMsgId: '7' })
  });
  const client = createGtalkClient({ ...config, fetchImpl });
  const id = await client.sendPhoto({
    channelId: '10',
    caption: 'Báo cáo',
    image: { data: Buffer.alloc(10), thumb: Buffer.alloc(3), width: 1500, height: 900, fileName: 'a.png', mimeType: 'image/png' }
  });
  assert.equal(id, '7');
  assert.deepEqual(calls.map(c => c.url.replace('https://mbff.ghn.vn', '')), [
    '/api/gtalk/initiate-upload', 'https://s3/orig', 'https://s3/thumb', '/api/gtalk/complete-upload', '/api/gtalk/send-message'
  ]);
  assert.equal(calls[0].body.FileSize, '10');
  assert.equal(calls[0].body.Metadata, JSON.stringify({ width: 1500, height: 900 }));
  assert.deepEqual(calls[4].body.content.attachment, { caption: 'Báo cáo', items: [{ image: { fileId: '555', width: 1500, height: 900 } }] });
});

test('sendPhoto cancels the upload when the S3 PUT fails', async () => {
  const { calls, fetchImpl } = makeFetch({
    '/api/gtalk/initiate-upload': () => ok({ PresignedURL: 'https://s3/orig', PresignedThumbURL: 'https://s3/thumb', UploadId: 'u1' }),
    'https://s3/orig': () => ({ ok: false, status: 403 }),
    '/api/gtalk/cancel-upload': () => ok({ UploadId: 'u1' })
  });
  const client = createGtalkClient({ ...config, fetchImpl });
  await assert.rejects(
    client.sendPhoto({ channelId: '10', image: { data: Buffer.alloc(1), thumb: Buffer.alloc(1), width: 1, height: 1 } }),
    /HTTP 403/
  );
  assert.equal(calls.at(-1).url, 'https://mbff.ghn.vn/api/gtalk/cancel-upload');
  assert.equal(calls.at(-1).body.UploadId, 'u1');
});

test('createDirectChannel resolves an employee code to a channel id', async () => {
  const { calls, fetchImpl } = makeFetch({ '/api/gtalk/create-server-direct-channel': () => ok({ channelId: '2037112448931287040' }) });
  const client = createGtalkClient({ ...config, fetchImpl });
  assert.equal(await client.createDirectChannel({ employeeCode: 1996 }), '2037112448931287040');
  assert.deepEqual(calls[0].body.identity, { identityChannel: 1, identityId: '1996' });
  assert.equal(calls[0].body.oaId, '1');
});
