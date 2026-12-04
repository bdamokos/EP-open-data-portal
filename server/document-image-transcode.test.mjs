import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
  assert.equal((await readdir(path.join(directory, 'document-image-renditions-v1'))).length, 2);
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
