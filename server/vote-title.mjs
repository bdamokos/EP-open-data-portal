// Title choice for a vote row; import-free so vote-record readers skip the ballot model.
export function pickTitle(titles,referenceTexts,language) {
  const usable=text=>typeof text==='string'&&text.trim();
  for(const source of [titles,referenceTexts]) {
    for(const code of [language,'en','mul'])if(usable(source?.[code]))return {text:source[code],language:code};
    const first=Object.entries(source||{}).find(([,text])=>usable(text));
    if(first)return {text:first[1],language:first[0]};
  }
  return {text:null,language:null};
}
