import sharp from 'sharp';
import {createHash} from 'node:crypto';
import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {HttpError} from './http-utils.mjs';
import {requestSignal, waitForRequest} from './request-budget.mjs';
import {CacheDiskBudget} from './cache-disk-budget.mjs';
import {writeCacheFile} from './cache-publication.mjs';

// Keep native work off the event loop, with one conversion at a time. The
// original JPEG and its public-source provenance remain in PortraitCache.
sharp.cache({memory: 8, files: 0, items: 16});
sharp.concurrency(1);

// Twice the largest CSS size each is shown at. `card` serves profile and grid
// cards; `thumb` serves list rows, saved items and other small avatars.
export const PORTRAIT_SIZES = Object.freeze({card: {width: 360, height: 420}, thumb: {width: 128, height: 150}});
export const PORTRAIT_FORMATS = Object.freeze({webp: 'image/webp', avif: 'image/avif'});

export async function portraitCard(body, {size = 'card', format = 'webp'} = {}) {
  const {width, height} = PORTRAIT_SIZES[size];
  const pipeline = sharp(body, {limitInputPixels: 25_000_000})
    .autoOrient().resize({width, height, fit: 'inside', withoutEnlargement: true});
  return (format === 'avif' ? pipeline.avif({quality: 52, effort: 4}) : pipeline.webp({quality: 72, effort: 5, smartSubsample: true}))
    .timeout({seconds: 5}).toBuffer();
}

const DISK_NAME = /^[a-f0-9]{64}-(?:card|thumb)-(?:webp|avif)\.bin$/;
export const PORTRAIT_RENDITION_DIRECTORY = 'portrait-renditions-v3';

function checkedRendition(body) {
  if (!body.length || body.length > 512 * 1024)
    throw new HttpError(502, 'portrait_size', 'Portrait too large.');
  return body;
}

export class PortraitRenditions {
  constructor({transform = portraitCard, maxBytes = 16 * 1024 * 1024, maxEntries = 1024,
    maxPending = 32, maxPendingBytes = 32 * 1024 * 1024, directory = null,
    maxDiskBytes = 48 * 1024 * 1024, maxDiskEntries = 20000} = {}) {
    Object.assign(this, {transform, maxBytes, maxEntries, maxPending, maxPendingBytes});
    this.cache = new Map(); this.bytes = 0;
    this.pending = new Map(); this.pendingBytes = 0; this.tail = Promise.resolve();
    // Renditions are derived from public source bytes and are always rebuildable.
    this.folder = directory ? path.join(directory, PORTRAIT_RENDITION_DIRECTORY) : null;
    this.budget = this.folder ? new CacheDiskBudget(this.folder, {maxBytes: maxDiskBytes, maxEntries: maxDiskEntries, pattern: DISK_NAME}) : null;
  }

  async fromDisk(name) {
    if (!this.folder) return null;
    try {
      const file = path.join(this.folder, name), info = await stat(file);
      if (!info.isFile() || info.size > 512 * 1024) return null;
      const body = await readFile(file);
      this.budget.used(name);
      return body.length ? body : null;
    } catch {return null;}
  }

  async toDisk(name, body) {
    if (!this.folder) return;
    try {if (await writeCacheFile(path.join(this.folder, name), body, {signal: null})) await this.budget.saved(name, body.length);} catch {/* memory still serves */}
  }

  async load(diskName, original, options) {
    const stored = await this.fromDisk(diskName);
    if (stored) return checkedRendition(stored);

    // Only misses join the queue. A reader abort must never release the next
    // native operation before this conversion and its publication settle.
    const conversion = this.tail.then(async () => {
      let converted;
      try {converted = await this.transform(original, options);}
      catch {throw new HttpError(502, 'portrait_unavailable', 'Portrait unavailable.');}
      checkedRendition(converted);
      await this.toDisk(diskName, converted);
      return converted;
    });
    this.tail = conversion.catch(() => {});
    return conversion;
  }

  async get(image, {size = 'card', format = 'webp'} = {}) {
    requestSignal()?.throwIfAborted();
    const originalSha256 = createHash('sha256').update(image.body).digest('hex');
    // Transform version is part of the representation identity, not source provenance.
    const key = `${size}-${format}-v3:${originalSha256}`, diskName = `${originalSha256}-${size}-${format}.bin`;
    let body = this.cache.get(key);
    if (body) {this.cache.delete(key); this.cache.set(key, body);}
    else {
      let job = this.pending.get(key);
      if (!job) {
        if (this.pending.size >= this.maxPending || this.pendingBytes + image.body.length > this.maxPendingBytes)
          throw Object.assign(new HttpError(503, 'upstream_busy', 'Portrait unavailable.'), {retryAfter: 1});
        this.pendingBytes += image.body.length;
        // Admission and coalescing cover both the disk lookup and any conversion.
        job = this.load(diskName, image.body, {size, format}).then(converted => {
          if (converted.length <= this.maxBytes && this.maxEntries > 0) {
            this.cache.set(key, converted); this.bytes += converted.length;
            while (this.bytes > this.maxBytes || this.cache.size > this.maxEntries) {
              const oldest = this.cache.keys().next().value;
              this.bytes -= this.cache.get(oldest).length; this.cache.delete(oldest);
            }
          }
          return converted;
        }).finally(() => {this.pending.delete(key); this.pendingBytes -= image.body.length;});
        this.pending.set(key, job);
      }
      body = await waitForRequest(job);
    }
    // Revalidation of unchanged source bytes must still advance HTTP freshness.
    return {...image, body, contentType: PORTRAIT_FORMATS[format], originalSha256, rendition: `${size}-v3`};
  }
}

export const portraitRenditions = new PortraitRenditions({directory: process.env.ODP_CACHE_DIR || null});
