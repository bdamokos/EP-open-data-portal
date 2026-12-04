import existing from './ui-locales/existing.json' with {type:'json'};
import reviewedPluralForms from './ui-locales/plural-forms.json' with {type:'json'};
import {createUiCatalogueI18n, uiMessageId} from './uiCataloguesCore.mjs';

export {uiMessageId};

/** Snapshot UI dictionaries; caller-owned dictionaries and parliamentary data stay untouched. */
export function createAppUiI18n(catalogues = {}, pluralForms = reviewedPluralForms) {
  return createUiCatalogueI18n(catalogues, pluralForms, existing);
}
