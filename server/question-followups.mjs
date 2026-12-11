import {languagePreference} from './language-order.mjs';
import {questionFromSource} from './insights-model.mjs';
import {followupReferences} from './question-followup-match.mjs';

export const QUESTION_FOLLOWUPS_VERSION=1;
const questionId=/^[EPO]-10-20\d{2}-\d{6}$/;
// Use the corpus FTS index for candidate selection only. An official number in a
// header, ordinary citation or joint answer does not establish a follow-up.
export function questionFollowups(store,{ids,language,expectedGeneration}) {
  const unavailable={version:QUESTION_FOLLOWUPS_VERSION,ready:false,records:[]};
  if(!store.attachIndex())return unavailable;
  return store.snapshot(()=>{
    const {generation,published}=store.indexState();
    if(!published||expectedGeneration!==undefined&&generation!==expectedGeneration)return unavailable;
    const db=store.db;
    const source=db.prepare("SELECT body,fetched_at FROM idx.sources WHERE generation=? AND key=? AND kind='document'");
    const member=db.prepare('SELECT body FROM idx.members WHERE id=?');
    const questions=new Map();
    function lookup(id) {
      if(!questions.has(id)) {
        const key='/parliamentary-questions/'+id,row=source.get(generation,key);
        const q=row&&questionFromSource({work:JSON.parse(row.body),key,fetchedAt:row.fetched_at});
        questions.set(id,q?.id===id&&/^\d{4}-\d\d-\d\d$/.test(q.date)?q:null);
      }
      return questions.get(id);
    }
    const targets=new Map(ids.map(id=>[id,new Map()]));
    // FTS5 tokenises both the printed E-000123/2026 and the document URI
    // E-10-2026-000123. Only validated numeric terms enter MATCH.
    const match=[...new Set(ids.map(id=>id.slice(-6)))].map(n=>'"'+n+'"').join(' OR ');
    const rows=db.prepare(`SELECT d.source_id,t.body,t.source_url,t.fetched_at
      FROM texts_fts CROSS JOIN texts t ON t.id=texts_fts.rowid
      CROSS JOIN documents d ON d.id=t.document_id
      WHERE texts_fts MATCH ? AND t.language='en' AND d.kind='question' AND d.term=10
      LIMIT 1001`);
    let scanned=0;
    for(const row of rows.iterate(match)) {
      if(++scanned>1000)return unavailable;
      if(!questionId.test(row.source_id))continue;
      for(const {id,excerpt} of followupReferences(row.body)) {
        const matches=targets.get(id);
        if(!matches||row.source_id===id)continue;
        const earlier=lookup(id),later=lookup(row.source_id);
        if(!earlier||!later||later.date<=earlier.date)continue;
        if(matches.get(later.id)?.fetchedAt>=row.fetched_at)continue;
        const authors=later.authors.map(({id})=>({id,name:JSON.parse(member.get(id)?.body||'{}').name||null}));
        const sameAuthor=authors.length&&earlier.authors.length?authors.some(a=>earlier.authors.some(b=>a.id===b.id)):null;
        const titleLanguage=languagePreference(Object.keys(later.titles).filter(k=>later.titles[k]?.trim()),language)[0]||null;
        matches.set(later.id,{id:later.id,date:later.date,title:later.titles[titleLanguage]||later.id,titleLanguage,
          authors,sameAuthor,excerpt,sourceUrl:row.source_url,fetchedAt:row.fetched_at});
      }
    }
    const records=[];
    for(const [id,matches] of targets) {
      if(!matches.size)continue;
      const followups=[...matches.values()].sort((a,b)=>Number(b.sameAuthor)-Number(a.sameAuthor)||b.date.localeCompare(a.date)||a.id.localeCompare(b.id));
      records.push({id,followups});
    }
    return {version:QUESTION_FOLLOWUPS_VERSION,ready:true,records};
  });
}
