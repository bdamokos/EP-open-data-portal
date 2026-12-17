// Pure speech-record helpers. The corpus store (and its per-request reader
// workers) needs these without loading odp.mjs, which starts upstream services
// and caches at import.
import {transcriptLanguage} from './transcript-language.mjs';
import {speechWebsite,languageCode} from './ep-links.mjs';
import {interventionMetadata} from './speech-interventions.mjs';
import {speechParagraphText} from './transcript-text.mjs';

export const allowedLanguages = new Set(
  "bg es cs da de et el en fr ga hr it lv lt hu mt nl pl pt ro sk sl fi sv".split(
    " ",
  ),
);
const tail = (value) =>
  String(value || "")
    .split("/")
    .at(-1);
// Pass the intervention when this activity's XML is already parsed. It is a named
// option because callers map this function over rows, which supplies an index.
export function speechSummary(activity,{intervention=interventionMetadata(activity)}={}) {
  const doc =
    activity.recorded_in_a_realization_of?.find((x) => typeof x === "object") ||
    {};
  return {
    ...(intervention.type==='procedure'?{websiteUrl:null,websiteLanguage:null}:speechWebsite(doc)),
    id: activity.activity_id,
    date: activity.activity_date,
    start: activity.activity_start_date || null,
    end: activity.activity_end_date || null,
    titles: activity.activity_label || {},
    kind: tail(activity.had_activity_type),
    reference: doc.number || "",
    originalLanguages: doc.originalLanguage || doc.originalLanguageURI || [],
    participants: activity.had_participation?.had_participant_person || [],
    intervention,
  };
}
export function transcriptFragments(docs,{readableOnly=false}={}) {
  const fragments = Object.assign(
    {},
    ...docs
      .filter((x) => x && typeof x === "object")
      .map((d) => d["api:xmlFragment"] || {}),
  );
  const sourceKeys=Object.fromEntries(Object.keys(fragments).map(key=>[key,key]));
  const paragraphs={};
  if(readableOnly)for(const [key,xml] of Object.entries(fragments)) {
    const text=speechParagraphText(xml);if(text.trim())paragraphs[key]=text;
    else {delete fragments[key];delete sourceKeys[key];}
  }
  // Some originals are stored under `mul` even when the XML identifies one
  // actual language. Expose that language to the reader without losing its key.
  if(typeof fragments.mul==='string') {
    const info=transcriptLanguage(fragments.mul);
    const actual=info.tags.length===1&&allowedLanguages.has(info.tags[0])&&!info.machine?info.tags[0]:null;
    if(actual) {
      if(!fragments[actual] || transcriptLanguage(fragments[actual]).machine){fragments[actual]=fragments.mul;sourceKeys[actual]='mul';if(readableOnly)paragraphs[actual]=paragraphs.mul;}
      delete fragments.mul;delete sourceKeys.mul;
      delete paragraphs.mul;
    }
  }
  return {fragments,sourceKeys,paragraphs};
}
export function chooseTranscript(docs, language,options) {
  const {fragments,sourceKeys}=transcriptFragments(docs,options);
  const entries = Object.entries(fragments).filter(
    ([, xml]) => typeof xml === "string" && xml,
  );
  const infos = entries.map(([, xml]) => transcriptLanguage(xml));
  const declaredSource = docs.flatMap(doc => {
    const value = doc?.originalLanguage || doc?.originalLanguageURI || [];
    return Array.isArray(value) ? value : [value];
  }).map(languageCode).find(Boolean);
  const sourceLanguage = declaredSource || infos.flatMap((info) => info.tags)
    .find((tag) => tag.includes("-t-"))?.split("-t-")[0] ||
    infos.map((info) => info.originalLanguage).find(Boolean);
  const original = sourceLanguage && entries.find(([key, xml]) => {
    const info = transcriptLanguage(xml);
    return (info.tags.length || Boolean(declaredSource)) &&
      !info.tags.some((tag) => tag.includes("-t-")) &&
      key === sourceLanguage;
  })?.[0];
  const textLanguage =
    typeof fragments[language] === "string" && fragments[language]
      ? language
      : original ||
        Object.keys(fragments).find(
          (k) => typeof fragments[k] === "string" && fragments[k],
        ) ||
        null;
  const selectedInfo = transcriptLanguage(textLanguage ? fragments[textLanguage] : null);
  return {
    textLanguage,
    xml: textLanguage ? fragments[textLanguage] : null,
    languageTags: selectedInfo.tags,
    translationType: !textLanguage ? null : selectedInfo.machine ? "machine" :
      textLanguage === original ? "original" : "unspecified",
    availableTextLanguages: Object.keys(fragments).filter(
      (k) => typeof fragments[k] === "string" && fragments[k],
    ),
    ...(textLanguage&&sourceKeys[textLanguage]!==textLanguage?{sourceFragmentKey:sourceKeys[textLanguage]}:{}),
  };
}
