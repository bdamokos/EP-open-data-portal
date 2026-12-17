import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {normalizePath, parseSync} from 'vite';
import {composeUiSource, composeUiTranslations} from '../src/uiCatalogueComposition.mjs';
import {createUiI18n, UI_LANGUAGES} from '../src/uiI18n.mjs';

const own = Object.hasOwn;
const sourceFile = name => /\.(?:tsx?|mjs)$/.test(name) && !/\.test\.|\.d\.m?ts$|(?:^|\/)test-support\//.test(name);
// The page loads these two scripts itself.
const entries = ['src/initialShell.ts', 'src/main.tsx'];
const catalogueFile = name => name.startsWith('src/ui-locales/') || name.startsWith('src/ui-counted-');
// Messages shared by several lazy modules get a module of their own only from this many bytes;
// below it, repeating them costs less than another request.
const minSharedBytes = 2048;

function listFiles(rootDir, directory) {
  return readdirSync(path.join(rootDir, directory), {recursive: true}).map(name => `${directory}/${normalizePath(name)}`).sort();
}

// Every string a module holds, and the modules it may load statically. Type-only imports without
// the keyword count as loaded, which can only move messages towards startup.
function readModule(file, code) {
  const {program, errors} = parseSync(file, code);
  if (errors.length) throw new Error(`split-ui-messages: cannot parse ${file}: ${errors[0].message}`);
  const strings = new Set(), imports = [];
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) && node.source) {
      if (node.importKind !== 'type' && node.exportKind !== 'type') imports.push(node.source.value);
      return;
    }
    if (node.type === 'Literal' && typeof node.value === 'string') strings.add(node.value);
    else if (node.type === 'TemplateElement' && node.value.cooked) strings.add(node.value.cooked);
    for (const value of Object.values(node)) walk(value);
  })(program);
  return {strings, imports};
}

/**
 * Divide the English messages between startup and the lazy modules that ask for them.
 * A module asks for an ID it spells out, and for every ID that starts with a dotted string it
 * holds ('topics.kind.' + kind). IDs that reach the page in API responses, and IDs no module
 * mentions, load at startup.
 */
export function splitUiMessages(rootDir) {
  const json = name => JSON.parse(readFileSync(path.join(rootDir, 'src', name), 'utf8'));
  const english = json('ui-locales/en.json'), allAliases = json('ui-locales/aliases.json');
  const existing = json('ui-locales/existing.json'), forms = json('ui-locales/plural-forms.json');
  const neutral = json('ui-counted-neutral.json'), counted = json('ui-counted-source.json'), pairs = json('ui-locales/plural-pairs.json');
  const source = composeUiSource({english, neutral, counted, pairs});
  const messageId = id => own(allAliases, id) ? allAliases[id] : id;
  const locales = Object.fromEntries(UI_LANGUAGES.filter(language => language !== 'en').map(language => [language, composeUiTranslations({
    language, existing: existing[language], catalogue: json(`ui-locales/${language}.json`), forms: forms[language], source, counted, pairs, messageId,
  })]));
  // The browser skips this comparison for messages it has not loaded yet.
  createUiI18n({source, translations: locales});

  const ids = [...new Set([...Object.keys(source), ...Object.keys(allAliases)])].sort();
  const known = new Set(ids);
  function idsFor(strings) {
    const found = new Set();
    for (const text of strings) {
      if (known.has(text)) found.add(text);
      if (!text.includes('.')) continue;
      let low = 0, high = ids.length;
      while (low < high) { const middle = (low + high) >> 1; if (ids[middle] < text) low = middle + 1; else high = middle; }
      for (; low < ids.length && ids[low].startsWith(text); low++) found.add(ids[low]);
    }
    return found;
  }

  const references = new Map(), imports = new Map(), always = new Set();
  for (const file of [...listFiles(rootDir, 'src'), ...listFiles(rootDir, 'server')]) {
    if (file.endsWith('.json') && file.startsWith('src/') && !catalogueFile(file)) {
      const strings = [];
      JSON.parse(readFileSync(path.join(rootDir, file), 'utf8'), (key, value) => { strings.push(key); if (typeof value === 'string') strings.push(value); return value; });
      for (const id of idsFor(strings)) always.add(id);
    }
    if (!sourceFile(file)) continue;
    const module = readModule(file, readFileSync(path.join(rootDir, file), 'utf8'));
    references.set(file, idsFor(module.strings));
    imports.set(file, module.imports);
    if (file.startsWith('server/')) for (const id of references.get(file)) always.add(id);
  }
  const visited = new Set();
  function visit(file) {
    if (!imports.has(file) || visited.has(file)) return;
    visited.add(file);
    for (const id of references.get(file)) always.add(id);
    for (const specifier of imports.get(file)) {
      if (!specifier.startsWith('.')) continue;
      const target = path.posix.join(path.posix.dirname(file), specifier);
      for (const extension of ['', '.ts', '.tsx', '.mjs']) visit(target + extension);
    }
  }
  for (const entry of entries) {
    if (!imports.has(entry)) throw new Error(`split-ui-messages: ${entry} is missing`);
    visit(entry);
  }

  const mentioned = new Set([...references.values()].flatMap(found => [...found]));
  for (const id of mentioned) mentioned.add(messageId(id));
  for (const id of Object.keys(source)) if (!mentioned.has(id)) always.add(id);

  function part(wanted, loaded = {messages: {}, aliases: {}}) {
    const messages = {}, aliases = {};
    for (const id of [...wanted].sort()) {
      if (own(allAliases, id) && !own(loaded.aliases, id)) aliases[id] = allAliases[id];
      const target = messageId(id);
      if (!own(loaded.messages, target)) messages[target] = source[target];
    }
    return {messages, aliases};
  }
  const startup = part(always);

  // Group lazy IDs by the exact set of modules that ask for them.
  const users = new Map();
  for (const [file, found] of references) {
    if (!file.startsWith('src/')) continue;
    for (const id of found) if (!always.has(id)) users.set(id, [...users.get(id) ?? [], file]);
  }
  const groups = new Map();
  for (const [id, files] of users) {
    const key = files.join('\n');
    if (!groups.has(key)) groups.set(key, {files, ids: []});
    groups.get(key).ids.push(id);
  }
  const ownIds = new Map(), parts = new Map(), modules = new Map();
  const use = (file, name) => modules.set(file, [...modules.get(file) ?? [], name]);
  for (const {files, ids: group} of groups.values()) {
    const shared = part(group, startup);
    if (files.length > 1 && JSON.stringify(shared).length >= minSharedBytes) {
      const name = `shared-${createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 12)}`;
      parts.set(name, shared);
      for (const file of files) use(file, name);
    } else for (const file of files) ownIds.set(file, [...ownIds.get(file) ?? [], ...group]);
  }
  for (const [file, wanted] of ownIds) {
    const found = part(wanted, startup);
    if (!Object.keys(found.messages).length && !Object.keys(found.aliases).length) continue;
    parts.set(file, found);
    use(file, file);
  }
  return {source, aliases: allAliases, locales, references, startup, parts, modules,
    unusedAliases: Object.keys(allAliases).filter(id => !mentioned.has(id))};
}

/**
 * Browser builds only. Startup dictionaries shrink to the startup messages, and each lazy module
 * imports its own, so they are registered before any of that module's code runs. The dev server
 * and tests load the full catalogue.
 */
export function splitUiMessagesPlugin(rootDir) {
  const prefix = 'virtual:ui-messages/', root = normalizePath(path.resolve(rootDir));
  const core = `${root}/src/uiCataloguesCore.mjs`;
  const relative = id => { const clean = normalizePath(id.split('?')[0]); return clean.startsWith(`${root}/`) ? clean.slice(root.length + 1) : null; };
  let split;
  return {
    name: 'split-ui-messages',
    enforce: 'pre',
    apply: (config, {command}) => command === 'build' && !config.build?.ssr,
    config: () => ({define: {__UI_MESSAGES_SPLIT__: 'true'}}),
    buildStart() {
      split = splitUiMessages(rootDir);
    },
    resolveId(id) {
      return id.startsWith(prefix) ? `\0${id}` : null;
    },
    load(id) {
      if (id.startsWith(`\0${prefix}`)) {
        const {messages, aliases} = split.parts.get(id.slice(prefix.length + 1));
        const value = data => `JSON.parse(${JSON.stringify(JSON.stringify(data))})`;
        return {
          code: `import {registerUiMessages} from ${JSON.stringify(core)};\nregisterUiMessages(${value(messages)}${Object.keys(aliases).length ? `, ${value(aliases)}` : ''});`,
          map: {mappings: ''}, moduleSideEffects: true,
        };
      }
      const file = relative(id);
      if (!file || !catalogueFile(file)) return null;
      const language = /^src\/ui-locales\/([a-z]{2})\.json$/.exec(file)?.[1];
      const replacement = language === 'en' ? split.startup.messages : language ? split.locales[language]
        : file === 'src/ui-locales/aliases.json' ? split.startup.aliases
        // Their content is already part of the composed messages.
        : file === 'src/ui-locales/plural-pairs.json' ? [] : file.startsWith('src/ui-counted-') ? {} : undefined;
      return replacement === undefined ? null : JSON.stringify(replacement);
    },
    transform(code, id) {
      const names = split.modules.get(relative(id));
      // Appended, so the module's source map still fits; imports run first wherever they stand.
      return names ? {code: `${code}\n${names.map(name => `import ${JSON.stringify(prefix + name)};`).join('')}\n`, map: null} : null;
    },
  };
}
