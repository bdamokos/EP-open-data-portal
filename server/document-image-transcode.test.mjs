import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runWithRequestSignal} from './request-budget.mjs';
import {DocumentImageStore, transcodeDocumentImage} from './document-image-store.mjs';

const raw = Buffer.alloc(300 * 300 * 3); for (let i = 0; i < raw.length; i++) raw[i] = (i / 3 | 0) % 300 < 150 ? 20 : 200;
const sha = body => createHash('sha256').update(body).digest('hex');

test('PNG and JPEG are served as smaller WebP only; the original digest and bytes stay the identity', async t => {
  const directory = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'document-image-transcode-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const png = await sharp(raw, {raw: {width: 300, height: 300, channels: 3}}).png({compressionLevel: 0}).toBuffer();
  const jpeg = await sharp(raw, {raw: {width: 300, height: 300, channels: 3}}).jpeg({quality: 100}).toBuffer();
  const sourceHash = 'a'.repeat(64), store = new DocumentImageStore(), assets = {};
  for (const [data, mime] of [[png, 'image/png'], [jpeg, 'image/jpeg']]) assets[sha(data)] = {data: data.toString('base64'), sha256: sha(data), mime, width: 300, height: 300};
  await store.publish({sourceHash, imageAssets: assets}, {directory});
  for (const [original, mime] of [[png, 'image/png'], [jpeg, 'image/jpeg']]) {
    const served = await store.read(sourceHash, sha(original), {directory});
    assert.equal(served.mime, 'image/webp'); assert(served.body.length < original.length, mime);
    assert.equal((await sharp(served.body).metadata()).format, 'webp');
    assert.equal(served.rendition, 'webp');
  }
  assert.equal((await readdir(path.join(directory, 'document-image-renditions-v2'))).length, 2);
  // A fresh store reads the stored rendition and still verifies the original digest.
  const restarted = await new DocumentImageStore().read(sourceHash, sha(png), {directory});
  assert.equal(restarted.mime, 'image/webp');
});

test('an image that does not shrink, or cannot be decoded, is served unchanged', async () => {
  const tiny = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1cAAAAASUVORK5CYII=', 'base64');
  assert.equal(await transcodeDocumentImage(tiny, 'image/png'), null);
  assert.equal(await transcodeDocumentImage(Buffer.from('BM-not-an-image'), 'image/bmp'), null);
  assert.equal(await transcodeDocumentImage(Buffer.from('broken'), 'image/png'), null);
});

test('document photos are rotated upright by their EXIF orientation', async () => {
  const wide = Buffer.alloc(400 * 200 * 3); for (let i = 0; i < wide.length; i++) wide[i] = (i / 3 | 0) % 400 < 200 ? 20 : 220;
  const jpeg = await sharp(wide, {raw: {width: 400, height: 200, channels: 3}}).jpeg({quality: 100}).withMetadata({orientation: 6}).toBuffer();
  assert.equal((await sharp(jpeg).metadata()).orientation, 6);
  const sourceHash = 'c'.repeat(64), store = new DocumentImageStore();
  await store.publish({sourceHash, imageAssets: {[sha(jpeg)]: {data: jpeg.toString('base64'), sha256: sha(jpeg), mime: 'image/jpeg', width: 400, height: 200}}});
  const served = await store.read(sourceHash, sha(jpeg), {directory: null});
  const meta = await sharp(served.body).metadata();
  assert.equal(served.mime, 'image/webp');
  assert.deepEqual([meta.width, meta.height], [200, 400]);
  assert.deepEqual([served.width, served.height], [200, 400]);
});

test('concurrent reads share one conversion, a cancelled reader does not stop others, and the queue is bounded', async () => {
  const png = await sharp(raw, {raw: {width: 300, height: 300, channels: 3}}).png({compressionLevel: 0}).toBuffer();
  const sourceHash = 'd'.repeat(64), id = sha(png);
  let calls = 0, release;
  const gate = new Promise(resolve => {release = resolve;});
  const store = new DocumentImageStore({maxPending: 1, transform: async (body, mime) => {calls++; await gate; return transcodeDocumentImage(body, mime);}});
  await store.publish({sourceHash, imageAssets: {[id]: {data: png.toString('base64'), sha256: id, mime: 'image/png', width: 300, height: 300}}});
  const cancelled = new AbortController();
  const options = {directory: null};
  const first = store.read(sourceHash, id, options);
  const second = runWithRequestSignal(cancelled.signal, () => store.read(sourceHash, id, options));
  const settled = second.then(() => 'ok', error => error);
  await new Promise(resolve => setTimeout(resolve, 20));
  // A different image cannot enter the full queue.
  const other = Buffer.concat([png, Buffer.from([0])]);
  await store.publish({sourceHash, imageAssets: {[sha(other)]: {data: other.toString('base64'), sha256: sha(other), mime: 'image/png', width: 300, height: 300}}});
  await assert.rejects(store.read(sourceHash, sha(other), options), {code: 'upstream_busy'});
  cancelled.abort(new Error('closed'));
  release();
  assert.equal((await first).mime, 'image/webp');
  assert.equal((await settled).message, 'closed');
  assert.equal(calls, 1);
});

test('queued work nobody is waiting for is never started', async () => {
  const png = await sharp(raw, {raw: {width: 300, height: 300, channels: 3}}).png({compressionLevel: 0}).toBuffer();
  const sourceHash = 'e'.repeat(64), id = sha(png);
  let calls = 0;
  const store = new DocumentImageStore({transform: async () => {calls++; return null;}});
  await store.publish({sourceHash, imageAssets: {[id]: {data: png.toString('base64'), sha256: id, mime: 'image/png', width: 300, height: 300}}});
  let release; store.queue = new Promise(resolve => {release = resolve;});
  const controller = new AbortController();
  const read = runWithRequestSignal(controller.signal, () => store.read(sourceHash, id, {directory: null})).catch(error => error);
  await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort(new Error('closed'));
  release();
  assert.equal((await read).message, 'closed');
  await store.queue;
  assert.equal(calls, 0);
});
