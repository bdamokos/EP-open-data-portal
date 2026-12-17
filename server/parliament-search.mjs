import {createHash} from 'node:crypto';
import {sittingSnapshots} from './sitting-snapshot-store.mjs';
import {fastReadsReady} from './fast-read-projections.mjs';
import {questionCoverageRecords} from './insights-store.mjs';
import {HttpError} from './http-utils.mjs';
import {odp,odpLanguage} from './odp.mjs';
import {MeetingsReader} from './meetings-reader.mjs';
import {agendaTopics} from './insights-legislation-model.mjs';
import {suppliedTitles,canonical} from './insights-model.mjs';
import {languagePreference} from './language-order.mjs';
import {requestSignal} from './request-budget.mjs';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {comparable,exactReference} from './vote-evidence.mjs';
import {indexAvailability} from './availability-evidence.mjs';
import {brusselsDay} from './analysis-period.mjs';
import {periodAvailability} from './source-availability.mjs';
import {searchReference} from './search-reference.mjs';

export const PARLIAMENT_SEARCH_VERSION=9;
const types=['mep','topic','question'];
const fold=value=>String(value??'').normalize('NFKD').replace(/\p{M}/gu,'').toLocaleLowerCase();
const date=value=>/^\d{4}-\d{2}-\d{2}$/.test(value||'')&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
export function parliamentSearchQuery(params) {
  for(const key of params.keys())if(!['q','type','lang','offset','from','to'].includes(key)||params.getAll(key).length!==1)throw new HttpError(400,'invalid_query','Unsupported or repeated search parameter.');
  const query=params.get('q')?.trim(),type=params.get('type')||'all',raw=params.get('offset')||'0',offset=Number(raw),from=params.get('from'),to=params.get('to');
  if(!query||query.length>200||/[\u0000-\u001f\u007f]/u.test(query))throw new HttpError(400,'invalid_query','Enter up to 200 characters.');
  if(!['all',...types,'reference'].includes(type)||!/^\d+$/.test(raw)||!Number.isSafeInteger(offset)||offset>1000)throw new HttpError(400,'invalid_query','Choose a result type and page.');
  if(from&&!date(from)||to&&!date(to)||from&&to&&from>to)throw new HttpError(400,'invalid_date','Choose a valid date range.');
  const terms=[...query.matchAll(/"([^"]+)"|“([^”]+)”|(\S+)/gu)].map(m=>fold(m[1]||m[2]||m[3]));
  if(!terms.length)throw new HttpError(400,'invalid_query','Enter a search term.');
  return {query,terms,type,offset,from,to,language:odpLanguage(params.get('lang')||'en')};
}
const snapshotPage=(snapshot,params)=>{
  const page=snapshot?.pages.find(page=>Number(new URL(page.url).searchParams.get('offset'))===Number(params.offset||0));
  return page&&{...page,fetchedAt:Date.parse(page.fetchedAt)};
};
export const cachedAgendaRequest=(endpoint,params,options)=>{
  const id=endpoint.match(/^\/meetings\/(MTG-PL-\d{4}-\d{2}-\d{2})\/foreseen-activities$/)?.[1];
  const page=id&&snapshotPage(sittingSnapshots.read('agenda',1,id),params);
  return page?Promise.resolve(page):odp(endpoint,params,{...options,cachedOnly:true});
};

// Reads up to two pages. A failed page keeps the pages read before it.
async function agendaPages(sitting,request) {
  const pages=[];let missingPage=null,failed=false,limited=false;
  for(let page=0;page<2;page++) {
    try {
      const record=await request('/meetings/'+sitting.activity_id+'/foreseen-activities',{limit:50,offset:page*50});pages.push(record);
      if(!Array.isArray(record.payload.data))throw new TypeError('Parliament returned an unreadable agenda.');
      if(record.payload.data.length<50)break;
      if(page===1)limited=true;
    }catch(error){requestSignal()?.throwIfAborted();if(page>0)missingPage=page*50;if(error.code!=='odp_cache_miss')failed=true;break;}
  }
  return {pages,missingPage,failed,limited};
}
// Everything a search needs from one sitting's pages. Pages are named by index,
// so a later read of the same content keeps its own URL, date and freshness.
function prepareTopics(sitting,pages) {
  const observations=new Map(),conflicted=new Set(),conflicts=[];let invalid=false;
  for(const [page,record] of pages.entries())for(const node of Array.isArray(record.payload?.data)?record.payload.data:[]) {
    const uri=exactReference(node);if(!uri){invalid=true;continue;}
    const key=canonical(uri),previous=observations.get(key);
    if(!previous)observations.set(key,{node,page});
    else if(JSON.stringify(comparable(previous.node))!==JSON.stringify(comparable(node))) {
      conflicted.add(key);conflicts.push({id:key,sources:[previous.page,page]});
    }
  }
  const nodes=[...observations].filter(([key])=>!conflicted.has(key)).map(([,observation])=>observation.node);
  // A debate and its vote share their titles; hold each text once.
  const texts=new Map();let bytes=0;
  const keep=text=>{if(typeof text!=='string')return text;if(!texts.has(text)){texts.set(text,text);bytes+=textBytes(text);}return texts.get(text);};
  const retainedConflicts=Object.freeze(conflicts.map(conflict=>Object.freeze({id:keep(conflict.id),sources:Object.freeze([...conflict.sources])})));
  const topics=agendaTopics({payload:{data:[sitting]}},{...pages[0],payload:{data:nodes}}).map(({id,uri,titles,date})=>Object.freeze({
    id:keep(id),date:keep(date),titles:Object.freeze(Object.fromEntries(Object.entries(titles).map(([language,text])=>[keep(language),keep(text)]))),page:observations.get(uri).page,
    folded:Object.freeze([...new Set([id,...Object.values(titles)].map(value=>keep(fold(value))))]),
  }));
  return Object.freeze({invalid,bytes,topics:Object.freeze(topics),conflicts:retainedConflicts});
}
// The term holds a few hundred sittings. Once this much text is held, further
// sittings are prepared per search instead of evicting ones the next search needs.
const TOPIC_INDEX_BYTES=32*1024*1024;
const textBytes=text=>/[^\u0000-\u00ff]/.test(text)?2*text.length:text.length;
const stringBytes=value=>typeof value==='string'?textBytes(value):0;
const entryBytes=(id,entry)=>stringBytes(id)+stringBytes(entry.scheduled)+stringBytes(entry.stamp)+stringBytes(entry.payloadHash)
  +(entry.read?.pages||[]).reduce((sum,page)=>sum+stringBytes(page.url),0)+entry.prepared.bytes;

// Search existing public observations. This reader neither starts collection nor
// writes another index; missing retained calendars/agendas remain coverage gaps.
export class ParliamentSearch {
  constructor(store,{request=cachedAgendaRequest,clock=Date.now}={}){this.agendas=new Map();this.agendaBytes=0;this.store=store;this.request=request;this.clock=clock;this.meetings=new MeetingsReader({request,clock,snapshots:request===cachedAgendaRequest?sittingSnapshots:null});}
  // Content stamps of the agendas a snapshot read would serve now. The body ends
  // with its uncompressed checksum and length, so any rewrite changes the stamp.
  agendaStamps() {
    if(this.request!==cachedAgendaRequest)return null;
    try {
      return new Map(sittingSnapshots.connection()?.prepare("SELECT id,checked_at||':'||length(body)||':'||hex(substr(body,-8)) AS stamp FROM sitting_snapshots WHERE kind='agenda' AND version=1 AND complete=1 AND error IS NULL AND next_check>? AND body IS NOT NULL").all(sittingSnapshots.clock()).map(row=>[row.id,row.stamp]));
    }catch{return null;}
  }
  forgetAgenda(id) {
    const held=this.agendas.get(id);
    if(held){this.agendaBytes-=held.bytes;this.agendas.delete(id);}
  }
  holdAgenda(id,entry) {
    this.forgetAgenda(id);
    const bytes=entryBytes(id,entry);
    if(this.agendaBytes+bytes<=TOPIC_INDEX_BYTES){this.agendaBytes+=bytes;this.agendas.set(id,{...entry,bytes});}
  }
  // Preparing an agenda decodes, compares and folds every title, so it is kept
  // until its own content changes. Snapshot agendas are recognised by the stamp
  // read atomically with their body; other records are recognised by payload hash.
  async agenda(sitting,stamp) {
    const id=sitting.activity_id,scheduled=JSON.stringify(sitting.was_scheduled_in??null),held=this.agendas.get(id),same=held?.scheduled===scheduled;
    if(stamp&&same&&held.stamp===stamp)return {...held.read,prepared:held.prepared};
    if(stamp) {
      let actualStamp=null;
      const snapshot=sittingSnapshots.read('agenda',1,id,{onStamp:value=>{actualStamp=value;}});
      const read=await agendaPages(sitting,async(endpoint,params)=>{const page=snapshotPage(snapshot,params);if(!page)throw Object.assign(new Error('Not in the snapshot.'),{code:'odp_cache_miss'});return page;});
      if(read.pages.length&&read.missingPage===null&&!read.failed) {
        const prepared=prepareTopics(sitting,read.pages),pages=Object.freeze(read.pages.map(({url,fetchedAt,stale})=>Object.freeze({url,fetchedAt,stale})));
        if(actualStamp)this.holdAgenda(id,{scheduled,stamp:actualStamp,read:Object.freeze({...read,pages}),prepared});
        await yieldTurn();
        return {...read,pages,prepared};
      }
    }
    const read=await agendaPages(sitting,this.request);
    if(!read.pages.length)return {...read,prepared:null};
    const payloadHash=read.failed?null:createHash('sha256').update(JSON.stringify(read.pages.map(page=>page.payload))).digest('hex');
    if(same&&!read.failed&&held.payloadHash===payloadHash)return {...read,prepared:held.prepared};
    const prepared=prepareTopics(sitting,read.pages);
    if(!read.failed)this.holdAgenda(id,{scheduled,payloadHash,prepared});
    await yieldTurn();
    return {...read,prepared};
  }
  // A pasted reference is looked up by its exact keys; nothing is scanned.
  reference(query,generation) {
    const parsed=searchReference(query.query);
    if(!parsed)return null;
    const db=this.store.db,body=key=>{const row=db.prepare('SELECT body,fetched_at FROM sources WHERE generation=? AND key=?').get(generation,key);return row?{...JSON.parse(row.body),fetchedAt:row.fetched_at}:null;};
    const pick=titles=>{const language=languagePreference(Object.keys(titles||{}).filter(key=>typeof titles[key]==='string'&&titles[key].trim()),query.language)[0];return language?{title:titles[language],titleLanguage:language}:{title:null,titleLanguage:null};};
    const dossier=process=>{const row=body('/procedures/'+process);return row?.label?{reference:row.label,...pick(row.process_title)}:null;};
    const rows=(sql,...args)=>{try{return db.prepare(sql).all(...args);}catch(error){if(/no such table/.test(error.message))return [];throw error;}};
    const section=(results,extra={})=>({type:'reference',total:results.length,results,nextOffset:null,truncated:false,coverage:{complete:true,available:true,limited:false},input:parsed.kind,...extra});
    const missing=extra=>section([],{held:false,...extra});
    if(parsed.kind==='dossier') {
      const found=dossier(parsed.process);
      return found&&(!parsed.type||found.reference.endsWith('('+parsed.type+')'))?section([{id:found.reference,type:'reference',kind:'dossier',reference:found.reference,title:found.title,titleLanguage:found.titleLanguage,date:null,dossier:found.reference}]):missing();
    }
    if(parsed.kind==='commission')return section([],{held:null,lookup:{key:parsed.key,reference:parsed.label}});
    if(parsed.kind==='member') {
      const row=db.prepare('SELECT body FROM members WHERE id=?').get(parsed.id);
      if(!row)return parsed.explicit?missing():null;
      const member=JSON.parse(row.body);
      return section([{id:parsed.id,type:'reference',kind:'member',reference:parsed.id,title:member.name||[member.firstName,member.lastName].filter(Boolean).join(' ')||'MEP',titleLanguage:null,date:null,member:parsed.id}]);
    }
    const documents=parsed.keys.map(key=>[key,body(key)]).filter(([,row])=>row);
    if(!documents.length)return missing();
    const source=documents.find(([key])=>!key.startsWith('committee:'))?.[1];
    const processes=new Set();
    for(const [key,row] of documents) {
      if(key.startsWith('committee:'))for(const id of row.procedureIds||[])processes.add(id);
      else {
        for(const {procedure} of rows('SELECT procedure FROM dossier_documents WHERE generation=? AND source_key=?',generation,key))processes.add(procedure);
        for(const {procedure_id} of rows('SELECT procedure_id FROM committee_document_procedures WHERE generation=? AND source_key=?',generation,key))processes.add(procedure_id.replace(/^eli\/dl\/proc\//,''));
      }
    }
    const dossiers=[...processes].filter(id=>/^\d{4}-\d{4}[A-Z]?$/.test(id)).map(dossier).filter(Boolean);
    const linked=new Set(dossiers.map(found=>found.reference)).size===1?dossiers[0].reference:null;
    const titled=source?pick(source.title_dcterms):{title:null,titleLanguage:null};
    return section([{id:parsed.id,type:'reference',kind:/^A-/.test(parsed.id)?'report':'document',reference:source?.label||parsed.id,...titled,date:source?.document_date||null,dossier:linked}]);
  }
  // The generation and roster facts a search needs, with the meaning status()
  // gives them. The full status also counts every source and amendment row.
  servingState() {
    const store=this.store;
    if(!['readSnapshot','servingGeneration','hasRoster','get'].every(name=>typeof store[name]==='function'))return store.status();
    return store.readSnapshot(()=>({servingGeneration:store.servingGeneration(),currentMeps:store.hasRoster(),rosterFetchedAt:store.get('rosterFetchedAt')}));
  }
  async query(query) {
    const status=this.servingState(),generation=status.servingGeneration;
    if(!generation)throw new HttpError(503,'search_unavailable','Search unavailable.');
    const selected=types.filter(type=>query.type==='all'||query.type===type),matches=new Map(selected.map(type=>[type,[]]));
    const totals=new Map(selected.map(type=>[type,0]));
    const exactName=new Set();
    const compare=type=>(a,b)=>type==='mep'?exactName.has(b.id)-exactName.has(a.id)||a.title.localeCompare(b.title,query.language)||a.id.localeCompare(b.id):(b.date||'').localeCompare(a.date||'')||a.id.localeCompare(b.id);
    const add=result=>{const rows=matches.get(result.type);totals.set(result.type,totals.get(result.type)+1);rows.push(result);if(rows.length>2020){rows.sort(compare(result.type));rows.length=1010;}};
    const coverage=Object.fromEntries(selected.map(type=>[type,{complete:false,available:true,limited:false}]));
    const inPeriod=value=>(!query.from||value&&value>=query.from)&&(!query.to||value&&value<=query.to);
    const match=values=>values.some(value=>{const folded=fold(value);return query.terms.every(term=>folded.includes(term));});
    const title=(titles,fallback)=>{const language=languagePreference(Object.keys(titles).filter(key=>typeof titles[key]==='string'&&titles[key].trim()),query.language)[0];return {title:language?titles[language]:fallback,titleLanguage:language||null};};
    if(matches.has('mep')) {
      for(const row of this.store.db.prepare('SELECT id,body FROM members ORDER BY id').all()) {
        const member=JSON.parse(row.body),name=member.name||[member.firstName,member.lastName].filter(Boolean).join(' ');
        const names=[name,...(member.nameVariants||[]).map(variant=>variant.value)];
        if(match([row.id,...names])) {
          if(names.some(value=>value&&fold(value).split(/\s+/).join(' ')===query.terms.join(' ')))exactName.add(row.id);
          add({id:row.id,type:'mep',title:name||'MEP',titleLanguage:null,date:null,sourceUrl:'https://www.europarl.europa.eu/meps/en/'+row.id,source:{url:'https://data.europarl.europa.eu/api/v2/meps/show-current',fetchedAt:status.rosterFetchedAt||null}});
        }
      }
      coverage.mep.complete=Boolean(status.currentMeps);
    }
    if(matches.has('question')) {
      const projected=fastReadsReady(this.store,generation);
      const table=projected?'question_reads':'sources';
      const indexedTerms=(projected?query.terms:[]).filter(term=>[...term].length>=3);
      const titleMatch=indexedTerms.map(term=>'"'+term.replaceAll('"','""')+'"').join(' AND ');
      const args=[generation,...(titleMatch?[titleMatch]:[])];
      const rows=this.store.db.prepare(`SELECT key,json_extract(body,'$.identifier') id,json_extract(body,'$.document_date') date,
        json_extract(body,'$.title_dcterms') titles,(SELECT json_group_array(json_extract(expression.value,'$.title')) FROM json_each(${table}.body,'$.is_realized_by') expression) expression_titles,fetched_at
        FROM ${table} ${projected&&!titleMatch?'INDEXED BY read_question_window':''} WHERE generation=? ${titleMatch?'AND rowid IN (SELECT rowid FROM question_title_search WHERE question_title_search MATCH ?)':''} AND kind='document' AND (json_extract(body,'$.work_type') LIKE '%/QUESTION_WRITTEN' OR json_extract(body,'$.work_type') LIKE '%/QUESTION_WRITTEN_PRIORITY' OR json_extract(body,'$.work_type') LIKE '%/QUESTION_ORAL') ORDER BY json_extract(body,'$.document_date') DESC,key LIMIT 50001`).iterate(...args);
      const seen=new Set();let scanned=0,latestObservedDate=null;
      for(const row of rows) {
        if(scanned++===50000){coverage.question.limited=!(query.from||query.to)||Boolean(row.date&&(!query.from||row.date>=query.from));break;}
        if(scanned%250===0){await yieldTurn();requestSignal()?.throwIfAborted();}
        const id=row.id||row.key.split('/').at(-1);
        if(!/^[EOP]-10-\d{4}-\d{6}$/.test(id)||seen.has(id)||!inPeriod(row.date))continue;
        seen.add(id);
        if(row.date&&(!latestObservedDate||row.date>latestObservedDate))latestObservedDate=row.date;
        const titles=suppliedTitles({title_dcterms:JSON.parse(row.titles||'{}'),is_realized_by:JSON.parse(row.expression_titles||'[]').map(title=>({title}))});
        if(match([id,...Object.values(titles)]))add({id,type:'question',...title(titles,id),date:row.date,sourceUrl:`https://www.europarl.europa.eu/doceo/document/${id}_${query.language.toUpperCase()}.html`,source:{url:'https://data.europarl.europa.eu/api/v2'+row.key,fetchedAt:row.fetched_at}});
      }
      const frontierRecords=questionCoverageRecords(this.store,generation);
      coverage.question.availability=indexAvailability(this.store,{sourceKey:'questions',family:'questions',generation,start:query.from||'2024-07-16',end:query.to||brusselsDay(this.clock()),records:frontierRecords,limited:coverage.question.limited});
      // Completeness must also support an empty lookup; positive matches do
      // not close another known read failure in the same requested interval.
      coverage.question.complete=periodAvailability({start:query.from||'2024-07-16',end:query.to||brusselsDay(this.clock())},coverage.question.availability,0,{today:brusselsDay(this.clock())}).state==='observed';
    }
    if(matches.has('topic')) {
      const catalogue=await this.meetings.catalogue(),sittings=catalogue.nodes.slice(0,500);
      coverage.topic.available=catalogue.coverage.status!=='unavailable';
      coverage.topic.limited=catalogue.nodes.length>sittings.length;
      coverage.topic.catalogue=catalogue.coverage;
      const years=(catalogue.coverage.years||[]).filter(row=>(!query.from||row.year>=Number(query.from.slice(0,4)))&&(!query.to||row.year<=Number(query.to.slice(0,4))));
      coverage.topic.incompleteCalendarYears=years.filter(row=>row.state!=='complete').map(row=>row.year);
      const calendarComplete=catalogue.coverage.status==='complete'||years.length>0&&!coverage.topic.incompleteCalendarYears.length;
      coverage.topic.agendasRead=0;
      coverage.topic.missingAgendas=0;
      coverage.topic.pageLimitedAgendas=0;
      coverage.topic.missingAgendaPages=[];
      coverage.topic.conflicts=[];
      const seen=new Set(),stamps=this.agendaStamps(),current=new Set(sittings.map(sitting=>sitting.activity_id));
      for(const id of this.agendas.keys())if(!current.has(id))this.forgetAgenda(id);
      for(const sitting of sittings) {
        requestSignal()?.throwIfAborted();
        if(!inPeriod(sitting.activity_date))continue;
        const {pages,missingPage,failed,limited,prepared}=await this.agenda(sitting,stamps?.get(sitting.activity_id));
        requestSignal()?.throwIfAborted();
        if(missingPage!==null)coverage.topic.missingAgendaPages.push({sittingId:sitting.activity_id,offset:missingPage});
        if(failed||prepared?.invalid)coverage.topic.error=true;
        if(limited){coverage.topic.pageLimitedAgendas++;coverage.topic.limited=true;}
        if(!pages.length){coverage.topic.missingAgendas++;continue;}
        coverage.topic.agendasRead++;
        for(const {id,sources} of prepared.conflicts)coverage.topic.conflicts.push({id,sittingId:sitting.activity_id,sources:sources.map(index=>({url:pages[index].url,fetchedAt:new Date(pages[index].fetchedAt).toISOString()}))});
        for(const item of prepared.topics) {
          if(seen.has(item.id))continue;seen.add(item.id);
          const source=pages[item.page];
          if(item.folded.some(text=>query.terms.every(term=>text.includes(term))))add({id:item.id,type:'topic',...title(item.titles,item.id),date:item.date||sitting.activity_date,sittingId:sitting.activity_id,source:{url:source.url,fetchedAt:new Date(source.fetchedAt).toISOString(),stale:source.stale===true}});
        }
      }
      if(coverage.topic.missingAgendas&&!coverage.topic.agendasRead)coverage.topic.available=false;
      coverage.topic.complete=calendarComplete&&!coverage.topic.missingAgendas&&!coverage.topic.missingAgendaPages.length&&!coverage.topic.limited&&!coverage.topic.error&&!coverage.topic.conflicts.length;
    }
    const reference=['all','reference'].includes(query.type)?this.reference(query,generation):null;
    const sections=[...(reference?[reference]:[]),...selected.map(type=>{
      const rows=matches.get(type).sort(compare(type)),total=totals.get(type);
      const next=query.offset+10;
      return {type,total,results:rows.slice(query.offset,next),nextOffset:next<total&&next<=1000?next:null,truncated:total>1010,coverage:coverage[type]};
    })];
    if((this.store.servingGeneration?.()??this.store.status().servingGeneration)!==generation)throw new HttpError(409,'generation_changed','Search changed. Try again.');
    return {version:PARLIAMENT_SEARCH_VERSION,query:query.query,offset:query.offset,sections};
  }
}
