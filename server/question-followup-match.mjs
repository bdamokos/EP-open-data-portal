import {findReferences,questionCandidates} from './legal-reference-text.mjs';

// Only an explicit reference to an answer or a follow-up counts. In particular,
// "Question for written answer E-…" is the document's own heading.
const reply=String.raw`(?:answers?|repl(?:y|ies)|responses?)(?: (?:of|dated) \d{1,2} [a-z]+ \d{4}| (?:was |were )?given| from the (?:Commission|Council))? to`;
const follow=String.raw`(?:follow(?:ing)?[- ]up(?: questions?)? (?:to|on)|follow(?:ing|ed) on from|further to)`;
const qualifier=String.raw`(?:(?:the|a|my|our|previous|earlier|original|two|written|priority|parliamentary|follow-up) ){0,6}`;
const cue=new RegExp(String.raw`\b(?:(?:${reply}|${follow}) ${qualifier}(?:questions?(?: for written answer)? )?|(?:reply|follow-up questions?) )(?:No\.? )?\(?$`,'i');
const continuation=/^(?:, ?(?:and )?| and )(?:questions? )?\(?$/i;

function references(text) {
  const refs=findReferences(text).filter(r=>r.kind==='question'&&
    !/[\w/-]/.test(text[r.end]||'')&&!/[\w/=-]/.test(text[r.start-1]||''));
  // The text parser recognises Doceo links and short references. Authors also
  // paste full document identifiers without the URL, e.g. P-10-2025-002320-ASW_EN.
  for(const match of text.matchAll(/(?<![\w./=-])[EPO]-10-20\d{2}-\d{6}(?:-ASW)?(?:_[A-Z]{2})?(?![\w/-])/g)) {
    refs.push({text:match[0],start:match.index,end:match.index+match[0].length});
  }
  return refs.sort((a,b)=>a.start-b.start);
}

function questionId(ref) {
  // The short year/number is ambiguous at the 2024 term boundary. Never
  // discard a published term number by passing a URL through the short key.
  const explicit=ref.text.match(/(?:^|\/)([EPO]-\d{1,2}-(\d{4})-\d{6})/);
  if(explicit)return explicit[1].includes('-10-')&&Number(explicit[2])>=2024?explicit[1]:null;
  const candidates=questionCandidates(ref.key);
  return candidates.length===1&&candidates[0].includes('-10-')?candidates[0]:null;
}

export function followupReferences(body) {
  if(typeof body!=='string')return [];
  const text=body.replace(/\s+/g,' '),found=new Map();
  // Match typographic hyphens without changing quoted wording or offsets.
  const normalized=text.replace(/[‐‑]/g,'-');
  let listStart=null,lastEnd=0;
  for(const ref of references(normalized)) {
    const before=normalized.slice(Math.max(0,ref.start-160),ref.start);
    const phrase=cue.exec(before);
    if(phrase)listStart=ref.start-phrase[0].length;
    else if(listStart===null||!continuation.test(text.slice(lastEnd,ref.start)))listStart=null;
    lastEnd=ref.end;
    const answer=ref.text.includes('-ASW')||/^ ?\(ASW\)/.test(text.slice(ref.end,ref.end+6));
    if(!answer&&listStart===null)continue;
    const id=questionId(ref);
    if(!id||found.has(id))continue;
    const start=Math.max(0,(listStart??ref.start)-32,ref.start-160);
    const end=ref.end+100;
    const excerpt=(start?'…':'')+text.slice(start,end).toWellFormed().trim()+(end<text.length?'…':'');
    found.set(id,{id,excerpt});
  }
  return [...found.values()];
}
