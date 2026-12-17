// Pure composition of the checked-in dictionaries into whole UI messages. The browser build
// runs it once (scripts/split-ui-messages.mjs); tests and the dev server run it at startup.
// Composing an already composed catalogue leaves it unchanged.

/** English messages with their numeric contracts. */
export function composeUiSource({english, neutral, counted, pairs}) {
  const source={...english,...neutral,...counted};
  for(const pair of pairs)source[pair.other]={plural:pair.count,one:english[pair.one],other:english[pair.other]};
  return source;
}

/** One language's messages, with caller-owned dictionaries left untouched. */
export function composeUiTranslations({language, existing, catalogue, forms, source, counted, pairs, messageId}) {
  const messages={...existing,...catalogue};
  for(const pair of pairs) {
    const other=messages[pair.other],one=messages[pair.one];
    if(typeof other==='string')messages[pair.other]={plural:pair.count,other,...(typeof one==='string'?{one}:{})};
  }
  // Existing IDs gain explicit numeric contracts. Native other text is a
  // compatibility fallback until reviewed category forms are imported.
  for(const [id,original] of Object.entries(counted)) {
    const base=messages[id];
    if(typeof base==='string')messages[id]={plural:original.plural,other:base};
  }
  for(const [key,categories] of Object.entries(forms??{})) {
    const id=messageId(key),original=source[id];
    if(!original||typeof original!=='object'||!original.plural)throw new TypeError(`Unknown UI plural family: ${language}/${key}`);
    const base=messages[id];
    // Partial forms need a translated other form; no English dictionaries are
    // manufactured for languages whose translations have not arrived.
    if(typeof base!=='object'&&typeof categories.other!=='string')continue;
    messages[id]={...(typeof base==='object'?base:{}),plural:original.plural,...categories};
  }
  return messages;
}
