import {readFileSync, statSync} from 'node:fs';
import path from 'node:path';

const nonEnglishLocalePattern = /^([a-z]{2})\.json$/;
const jsonExpr = value => `JSON.parse(${JSON.stringify(JSON.stringify(value))})`;

export function splitUiLocaleDataPlugin(localesDir) {
  const existingPath = path.join(localesDir, 'existing.json');
  const pluralFormsPath = path.join(localesDir, 'plural-forms.json');
  let existingCache = null;
  let pluralFormsCache = null;

  function readCached(filePath, current) {
    const {mtimeMs, size} = statSync(filePath);
    if (current && current.mtimeMs === mtimeMs && current.size === size) return current;
    return {mtimeMs, size, data: JSON.parse(readFileSync(filePath, 'utf8'))};
  }

  return {
    name: 'split-ui-locale-data',
    buildStart() {
      existingCache = null;
      pluralFormsCache = null;
    },
    watchChange(changedId) {
      const cleanId = changedId.split('?')[0];
      if (cleanId === existingPath) existingCache = null;
      else if (cleanId === pluralFormsPath) pluralFormsCache = null;
    },
    transform(code, id) {
      const cleanId = id.split('?')[0];
      if (path.dirname(cleanId) !== localesDir) return null;
      const match = nonEnglishLocalePattern.exec(path.basename(cleanId));
      if (!match || match[1] === 'en') return null;
      const language = match[1];
      existingCache = readCached(existingPath, existingCache);
      pluralFormsCache = readCached(pluralFormsPath, pluralFormsCache);
      this.addWatchFile?.(existingPath);
      this.addWatchFile?.(pluralFormsPath);
      const existingSlice = existingCache.data[language];
      const pluralSlice = pluralFormsCache.data[language];
      return {
        code: `${code}\nexport const __uiExisting = ${existingSlice ? jsonExpr(existingSlice) : '{}'};\nexport const __uiPluralForms = ${pluralSlice ? jsonExpr(pluralSlice) : '{}'};\n`,
        map: {mappings: ''},
      };
    },
  };
}
