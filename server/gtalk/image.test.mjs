import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareGtalkImage } from './image.js';

// Dùng sharp thật nếu có (không có thì bỏ qua), vì đây là kiểm tra kích thước thumbnail.
let sharp;
try { sharp = (await import('sharp')).default; } catch { /* không cài sharp */ }

test('prepareGtalkImage returns size and a thumbnail within 600x600', { skip: !sharp }, async () => {
  const png = await sharp({ create: { width: 1500, height: 900, channels: 3, background: '#09f' } }).png().toBuffer();
  const image = await prepareGtalkImage(png, { fileName: 'bao-cao' });
  assert.equal(image.width, 1500);
  assert.equal(image.height, 900);
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.fileName, 'bao-cao.png');
  const meta = await sharp(image.thumb).metadata();
  assert.deepEqual([meta.width, meta.height], [600, 360]);
});

test('small image is not enlarged', { skip: !sharp }, async () => {
  const png = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#fff' } }).png().toBuffer();
  const meta = await sharp((await prepareGtalkImage(png)).thumb).metadata();
  assert.deepEqual([meta.width, meta.height], [200, 100]);
});

test('missing sharp gives an actionable message', async () => {
  await assert.rejects(prepareGtalkImage(Buffer.alloc(1), { loadSharp: async () => { throw new Error('nope'); } }), /npm i --no-save sharp/);
});
