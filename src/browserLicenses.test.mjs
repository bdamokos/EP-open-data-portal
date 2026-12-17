import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {chunkBrowserNotices, collectThirdPartyPackages} from '../scripts/browser-notices.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const normalize = text => text.replace(/\s+/g, ' ').trim();

test('production JavaScript retains full notices for every bundled dependency', async () => {
  const result = await build({
    root,
    logLevel: 'silent',
    build: {write: false, license: {fileName: 'licenses.json'}},
  });
  const inventory = JSON.parse(result.output.find(file => file.fileName === 'licenses.json').source);
  const notices = result.output.find(file => file.fileName === 'THIRD_PARTY_JAVASCRIPT_LICENSES.txt').source;
  assert.ok(!notices.includes('*/'), 'notice text must not terminate the JavaScript comment');
  const normalizedNotices = normalize(notices);
  const dependencyLicenseText = new Map();
  assert.ok(inventory.length > 0);
  for (const dependency of inventory) {
    assert.equal(dependency.identifier, dependency.name==='pdfjs-dist'?'Apache-2.0':'MIT', `review the licence for ${dependency.name}`);
    const key = `${dependency.name}@${dependency.version}`;
    assert.ok(notices.includes(key), `update notices for ${key}`);
    let text = dependency.text;
    if (!text) {
      // This release omits LICENSE in npm; the pinned upstream text is documented in THIRD_PARTY_NOTICES.md.
      assert.equal(key, '@nodable/entities@3.1.0');
      const reactLicense = await readFile(new URL('../node_modules/react/LICENSE', import.meta.url), 'utf8');
      text = `Copyright (c) 2026 Nodable\n\n${reactLicense.slice(reactLicense.indexOf('Permission is hereby granted'))}`;
    }
    const normalizedText = normalize(text);
    dependencyLicenseText.set(key, normalizedText);
    assert.ok(normalizedNotices.includes(normalizedText), `missing full licence text for ${dependency.name}`);
  }
  // Vite's injected modulepreload polyfill is not part of its package inventory.
  const viteLicense = await readFile(new URL('../node_modules/vite/LICENSE.md', import.meta.url), 'utf8');
  const coreLicense = viteLicense.split('# Licenses of bundled dependencies')[0].split('MIT License')[1];
  assert.ok(coreLicense?.includes('Copyright'), 'review Vite core licence extraction after an upgrade');
  assert.ok(normalizedNotices.includes(normalize(coreLicense)), 'missing Vite runtime licence');
  for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
    assert.ok(notices.includes(`pdfjs-dist/${dir}/`), `missing PDF asset notices for ${dir}`);
  }

  const chunks = result.output.filter(file => file.type === 'chunk');
  assert.ok(chunks.length > 0);
  let chunksWithBanner = 0;
  let chunksWithoutBanner = 0;
  let sawViteRuntime = false;
  let sawPdfjsChunk = false;
  for (const chunk of chunks) {
    const chunkPackages = collectThirdPartyPackages(chunk.moduleIds);
    const expectedNotices = chunkBrowserNotices(chunk, root).trim();
    const expectedBanner = expectedNotices ? `/*!\n${expectedNotices}\n*/` : '';
    const normalizedCode = normalize(chunk.code);
    for (const key of chunkPackages.keys()) {
      assert.ok(chunk.code.includes(key), `missing ${key} notice in ${chunk.fileName}`);
      if (dependencyLicenseText.has(key)) {
        assert.ok(normalizedCode.includes(dependencyLicenseText.get(key)), `missing full licence text for ${key} in ${chunk.fileName}`);
      }
    }
    if (expectedBanner) {
      chunksWithBanner++;
      // Vite may prepend its dynamic-import dependency helper after bundling.
      const bannerOffset = chunk.code.indexOf(expectedBanner);
      assert.ok(bannerOffset >= 0, `notices stripped from ${chunk.fileName}`);
      if (chunk.isEntry) {
        assert.ok(normalize(expectedBanner).includes(normalize(coreLicense)), `missing Vite runtime licence in entry ${chunk.fileName}`);
        sawViteRuntime = true;
        assert.ok(!expectedBanner.includes('pdfjs-dist@'), `entry ${chunk.fileName} must not embed pdfjs-dist notice`);
        assert.ok(!expectedBanner.includes('pdfjs-dist/standard_fonts/'), `entry ${chunk.fileName} must not embed PDF asset notices`);
      }
      if ([...chunkPackages.values()].some(({pkg}) => pkg.name === 'pdfjs-dist')) {
        sawPdfjsChunk = true;
        for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
          assert.ok(expectedBanner.includes(`pdfjs-dist/${dir}/`), `missing PDF asset notice for ${dir} in ${chunk.fileName}`);
        }
      }
      // Rolldown generates source-free re-export facades for shared lazy modules.
      // They have no original positions; every chunk containing source still needs a map.
      if (!chunk.map) {
        assert.equal(Object.keys(chunk.modules).length, 0, `missing source map for ${chunk.fileName}`);
        assert.match(chunk.code.slice(bannerOffset + expectedBanner.length).trim(), /^export\{[^}]+\}from["'][^"']+["'];?$/);
        continue;
      }
      // JSON data has no generated-code mappings. Code maps retain their offsets.
      if (!chunk.map.mappings) {
        assert(chunk.map.sources.every(source=>source.endsWith('.json')));
        continue;
      }
      const noticeLines = chunk.code.slice(0, bannerOffset + expectedBanner.length).split('\n').length;
      assert.ok(chunk.map.mappings.startsWith(';'.repeat(noticeLines)), 'source maps must account for the notice banner and preload helper');
    } else {
      chunksWithoutBanner++;
      assert.equal(chunkPackages.size, 0, `${chunk.fileName} bundles third-party modules without notices`);
      assert.ok(!chunk.code.includes('Third-party JavaScript notices'), `pure-app chunk ${chunk.fileName} must not embed third-party notices`);
      // The bundler's own module helpers have no source to map.
      if (chunk.moduleIds.length && chunk.moduleIds.every(id => id === '\0rolldown/runtime.js')) continue;
      if (!chunk.map) {
        assert.equal(Object.keys(chunk.modules).length, 0, `missing source map for ${chunk.fileName}`);
        assert.match(chunk.code.trim(), /^export\{[^}]+\}from["'][^"']+["'];?$/);
        continue;
      }
      if (!chunk.map.mappings) {
        assert(chunk.map.sources.every(source=>source.endsWith('.json')));
        continue;
      }
    }
  }
  assert.ok(chunksWithBanner > 0, 'expected at least one third-party chunk with embedded notices');
  assert.ok(chunksWithoutBanner > 0, 'expected pure-app and locale chunks without third-party notices');
  assert.ok(sawViteRuntime, 'expected entry chunk with Vite runtime licence');
  assert.ok(sawPdfjsChunk, 'expected pdfjs-dist chunk with PDF asset notices');

  const manifest = JSON.parse(result.output.find(file => file.fileName === '.vite/manifest.json').source);
  const emitted = new Set(Object.values(manifest).map(entry => entry.file));
  for (const chunk of chunks) assert(emitted.has(chunk.fileName), `chunk missing from immutable-asset manifest: ${chunk.fileName}`);
  const secondary = ['Topics', 'GroupVoices', 'Hemicycle', 'Legislation', 'QuestionTopics', 'OutsideVoices', 'Saved', 'Amendments', 'MemberVotes', 'MemberVoteRecord', 'DocumentContextReader', 'MemberMotionReader', 'DossierVoteText', 'ReadPage', 'MemberDetail', 'TextSearch'].map(name => `src/${name}.tsx`);
  // These sit behind another lazy view or shared chunk, so index.html need not import them itself.
  const nested = ['src/DossierVoteText.tsx', 'src/MemberMotionReader.tsx', 'node_modules/pdfjs-dist/build/pdf.mjs'];
  const dynamic = manifest['index.html'].dynamicImports;
  // TextSearch is shared by several lazy views, so its chunk is keyed by name rather than source path.
  const textSearchKeys = dynamic.filter(key => /^_TextSearch-[\w-]+\.js$/.test(key));
  assert.equal(textSearchKeys.length, 1, 'the header search must load through one lazy TextSearch chunk');
  assert.deepEqual(dynamic.filter(key=>!key.startsWith('src/ui-locales/') && !textSearchKeys.includes(key)).sort(), secondary.filter(key => key !== 'src/TextSearch.tsx' && !nested.includes(key)).sort());
  for (const key of nested) assert(Object.values(manifest).some(entry => entry.dynamicImports?.includes(key)), `${key} must retain a lazy boundary`);
  const languages='bg cs da de el es et fi fr ga hr hu it lt lv mt nl pl pt ro sk sl sv'.split(' ');

  // Shared runtime chunks may own nested dynamic imports; the vote text and PDF
  // readers must retain lazy boundaries regardless of the emitted owner.
  assert(Object.values(manifest).some(entry=>entry.dynamicImports?.includes('src/DossierVoteText.tsx')), 'vote text reader must retain its own lazy boundary');
  const initial = new Set();
  function visit(key) {
    if (initial.has(key)) return;
    initial.add(key);
    for (const imported of manifest[key].imports || []) visit(imported);
  }
  visit('index.html');
  const localeImports=[...new Set([...initial].flatMap(key=>manifest[key].dynamicImports??[]))].filter(key=>key.startsWith('src/ui-locales/'));
  assert.deepEqual(localeImports.sort(),languages.map(language=>`src/ui-locales/${language}.json`).sort());
  for (const key of [...secondary,...textSearchKeys,...nested,...languages.map(language=>`src/ui-locales/${language}.json`)]) assert(!initial.has(key), `${key} was pulled into the initial load`);
  // Startup code stays in one application file beside the React and bundler-helper files.
  assert.deepEqual([...initial].map(key => manifest[key].name).sort(), ['index', 'rolldown-runtime', 'vendor-react']);
  const initialFiles = new Set([...initial].map(key => manifest[key].file));
  const initialSources = chunks.filter(chunk => initialFiles.has(chunk.fileName)).flatMap(chunk => chunk.map?.sources ?? []);
  for (const name of ['Saved.tsx', 'Amendments.tsx', 'MemberVotes.tsx', 'DocumentContextReader.tsx', 'MemberMotionReader.tsx', 'DossierVoteText.tsx', 'MotionAmendments.tsx', 'europeMap.ts', 'worldMap.ts', 'PlacesMap.tsx', 'Topics.tsx', 'TopicTrends.tsx', 'pdf.mjs', 'plural-forms.json', 'existing.json', 'uiCatalogues.mjs', 'TextSearch.tsx', 'MemberDetail.tsx', 'InsightReaders.tsx', 'InsightCharts.tsx', 'SpeechInterventions.tsx']) {
    assert(!initialSources.some(source => source.endsWith('/' + name)), `${name} remains eager through another export`);
  }
  assert(!initialSources.some(source => source.includes('node_modules/fast-xml-parser/')), 'the browser must read XML natively, not bundle fast-xml-parser');

  // Each lazy locale chunk carries its own composed plural forms, without superseded labels.
  const huChunk = chunks.find(chunk => chunk.fileName === manifest['src/ui-locales/hu.json'].file);
  const gaChunk = chunks.find(chunk => chunk.fileName === manifest['src/ui-locales/ga.json'].file);
  assert.ok(huChunk && gaChunk, 'expected emitted locale chunks for hu and ga');
  assert.ok(huChunk.code.includes('EP-képviselő'), 'hu chunk must include its own plural-forms data');
  assert.ok(!huChunk.code.includes('Tagok'), 'hu chunk must not include labels its catalogue replaces');
  assert.ok(!huChunk.code.includes('bhFeisire'), 'hu chunk must not include other languages plural forms');
  assert.ok(gaChunk.code.includes('bhFeisire'), 'ga chunk must include its own plural-forms data');
  assert.ok(!gaChunk.code.includes('EP-képviselő'), 'ga chunk must not include other languages plural forms');
});
