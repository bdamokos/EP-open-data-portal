import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {browserNotices, chunkBrowserNotices} from './browser-notices.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
test('dependency upgrades refresh notice versions and texts without a source edit', () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'browser-notices-'));
  const directory = path.join(temporary, 'node_modules', 'example');
  mkdirSync(directory, {recursive: true});
  const manifest = (version, license = 'MIT') => writeFileSync(path.join(directory, 'package.json'), JSON.stringify({name: 'example', version, license}));
  const generate = () => browserNotices([path.join(directory, 'index.js')], root);
  try {
    manifest('1.0.0');
    writeFileSync(path.join(directory, 'LICENSE'), 'Original copyright and terms');
    assert.match(generate(), /example@1\.0\.0\n\nOriginal copyright and terms/);
    manifest('1.1.0');
    writeFileSync(path.join(directory, 'LICENSE'), 'Updated copyright and terms */');
    const updated = generate();
    assert.match(updated, /example@1\.1\.0\n\nUpdated copyright and terms \* \//);
    assert(!updated.includes('example@1.0.0'));
    manifest('1.1.0', 'unexpected');
    assert.throws(generate, /Review unexpected licence/);
    manifest('1.1.0');
    rmSync(path.join(directory, 'LICENSE'));
    assert.throws(generate, /Missing licence text/);
    writeFileSync(path.join(directory, 'LICENSE'), '');
    assert.throws(generate, /Empty licence text/);
  } finally { rmSync(temporary, {recursive: true, force: true}); }
});

test('per-chunk notices omit banners for pure-app chunks and scope Vite and PDF asset notices', () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'browser-notices-chunk-'));
  const directory = path.join(temporary, 'node_modules', 'example');
  mkdirSync(directory, {recursive: true});
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({name: 'example', version: '2.0.0', license: 'MIT'}));
  writeFileSync(path.join(directory, 'LICENSE'), 'Example MIT licence text');
  try {
    assert.equal(chunkBrowserNotices({isEntry: false, moduleIds: [path.join(root, 'src/Saved.tsx')]}, root), '');
    assert.equal(chunkBrowserNotices({isEntry: false, moduleIds: [path.join(root, 'src/ui-locales/hu.json')]}, root), '');

    const depOnly = chunkBrowserNotices({isEntry: false, moduleIds: [path.join(directory, 'index.js')]}, root);
    assert.match(depOnly, /example@2\.0\.0\n\nExample MIT licence text/);
    assert(!depOnly.includes('Vite modulepreload polyfill'));
    assert(!depOnly.includes('pdfjs-dist/'));

    const entryChunk = chunkBrowserNotices({isEntry: true, moduleIds: [path.join(directory, 'index.js')]}, root);
    assert.match(entryChunk, /example@2\.0\.0/);
    assert.match(entryChunk, /Vite modulepreload polyfill/);
    assert(!entryChunk.includes('pdfjs-dist/'));

    const preloadChunk = chunkBrowserNotices({isEntry: false, moduleIds: new Set(['\0vite/preload-helper.js'])}, root);
    assert.match(preloadChunk, /Vite modulepreload polyfill/);
    assert(!preloadChunk.includes('pdfjs-dist/'));

    const pdfChunk = chunkBrowserNotices({isEntry: false, moduleIds: [path.join(root, 'node_modules/pdfjs-dist/build/pdf.mjs')]}, root);
    assert.match(pdfChunk, /pdfjs-dist@/);
    assert.match(pdfChunk, /pdfjs-dist\/cmaps\//);
    assert.match(pdfChunk, /pdfjs-dist\/standard_fonts\//);
    assert.match(pdfChunk, /pdfjs-dist\/wasm\//);
    assert(!pdfChunk.includes('Vite modulepreload polyfill'));
  } finally { rmSync(temporary, {recursive: true, force: true}); }
});
