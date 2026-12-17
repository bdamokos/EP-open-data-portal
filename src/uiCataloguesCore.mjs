import {createUiI18n} from './uiI18n.mjs';
import {composeUiSource, composeUiTranslations} from './uiCatalogueComposition.mjs';
import english from './ui-locales/en.json' with {type:'json'};
import aliases from './ui-locales/aliases.json' with {type:'json'};
import neutral from './ui-counted-neutral.json' with {type:'json'};
import counted from './ui-counted-source.json' with {type:'json'};
import pairs from './ui-locales/plural-pairs.json' with {type:'json'};

// Set by scripts/split-ui-messages.mjs. The browser build then keeps only startup messages in the
// dictionaries above, and each lazy module registers its own before it runs.
const split=typeof __UI_MESSAGES_SPLIT__!=='undefined'&&__UI_MESSAGES_SPLIT__;
const source=composeUiSource({english,neutral,counted,pairs});
const messageIds={...aliases};
const instances=[];

export const uiMessageId = key => Object.hasOwn(messageIds,key)?messageIds[key]:key;

/** Add English messages, and any older IDs for them, to every existing and future formatter. */
export function registerUiMessages(messages, ids={}) {
  Object.assign(source,messages);
  Object.assign(messageIds,ids);
  for(const instance of instances)instance.extend(messages);
}

/** Snapshot UI dictionaries; caller-owned dictionaries and parliamentary data stay untouched. */
export function createUiCatalogueI18n(catalogues = {}, pluralForms = {}, existing = {}) {
  const translations={};
  for(const language of new Set([...Object.keys(existing),...Object.keys(catalogues),...Object.keys(pluralForms)])) {
    translations[language]=composeUiTranslations({language,existing:existing[language],catalogue:catalogues[language],
      forms:pluralForms[language],source,counted,pairs,messageId:uiMessageId});
  }
  const i18n=createUiI18n({source,translations,partialSource:split});
  if(split)instances.push(i18n);
  return Object.freeze({sourceLocale:i18n.sourceLocale,forLocale(language) {
    const formatter=i18n.forLocale(language);
    return Object.freeze({...formatter,
      t:(id,values,counts)=>formatter.t(uiMessageId(id),values,counts),
      messageLocale:id=>formatter.messageLocale(uiMessageId(id)),
      pluralCategoryFor:(id,value,type)=>formatter.pluralCategoryFor(uiMessageId(id),value,type),
      rich:(id,values,counts)=>formatter.rich(uiMessageId(id),values,counts),
    });
  }});
}
