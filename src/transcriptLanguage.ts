// Browser counterpart of server/transcript-language.mjs: the same annotation read
// with the native XML parser, so the browser bundle carries no XML library.
export function transcriptLanguage(xml:string|null|undefined) {
  const none={tags:[] as string[],machine:false,originalLanguage:null as string|null};
  if(!xml||/<!DOCTYPE|<!ENTITY/i.test(xml))return none;
  const doc=new DOMParser().parseFromString(xml,'application/xml');
  if(doc.getElementsByTagName('parsererror').length||!doc.documentElement)return none;
  const tags:string[]=[];
  for(const element of [doc.documentElement,...doc.documentElement.getElementsByTagName('*')]){
    const tag=element.getAttribute('xml:lang');
    if(tag)tags.push(tag.toLowerCase());
  }
  const translated=tags.find(tag=>tag.includes('-t-'));
  return {
    tags:[...new Set(tags)],
    machine:tags.some(tag=>/(?:^|-)mtec(?:-|$)/.test(tag)),
    originalLanguage:translated?translated.split('-t-')[0]:null,
  };
}
