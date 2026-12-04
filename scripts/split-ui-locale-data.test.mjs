import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {splitUiLocaleDataPlugin} from './split-ui-locale-data.mjs';

test('split-ui-locale-data invalidates cached slices when existing.json or plural-forms.json changes', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'split-ui-locale-data-'));
  const existingPath = path.join(dir, 'existing.json');
  const pluralFormsPath = path.join(dir, 'plural-forms.json');
  const huPath = path.join(dir, 'hu.json');
  const enPath = path.join(dir, 'en.json');
  try {
    writeFileSync(existingPath, JSON.stringify({hu: {k: 'initial-existing'}}));
    writeFileSync(pluralFormsPath, JSON.stringify({hu: {p: {other: 'initial-plural'}}}));
    writeFileSync(huPath, '{}');
    writeFileSync(enPath, '{}');

    const plugin = splitUiLocaleDataPlugin(dir);
    const watched = new Set();
    const ctx = {addWatchFile: file => watched.add(file)};

    assert.equal(plugin.transform.call(ctx, 'export default {};', enPath), null);
    assert.equal(plugin.transform.call(ctx, 'export default {};', existingPath), null);

    const first = plugin.transform.call(ctx, 'export default {};', huPath);
    assert.ok(first.code.includes('initial-existing'));
    assert.ok(first.code.includes('initial-plural'));
    assert.ok(watched.has(existingPath) && watched.has(pluralFormsPath));

    // Edit via watchChange invalidation.
    writeFileSync(existingPath, JSON.stringify({hu: {k: 'updated-existing'}}));
    plugin.watchChange(existingPath);
    const second = plugin.transform.call(ctx, 'export default {};', huPath);
    assert.ok(second.code.includes('updated-existing'));
    assert.ok(!second.code.includes('initial-existing'));

    // Edit on disk even without watchChange (detected by size/mtime check).
    writeFileSync(pluralFormsPath, JSON.stringify({hu: {p: {other: 'updated-plural-longer'}}}));
    const third = plugin.transform.call(ctx, 'export default {};', huPath);
    assert.ok(third.code.includes('updated-plural-longer'));
    assert.ok(!third.code.includes('initial-plural'));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
