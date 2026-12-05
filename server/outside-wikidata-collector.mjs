import {brusselsDay} from './analysis-period.mjs';
import {normalizeOutsideName,resolveOutsideSpeaker} from './outside-speaker-country.mjs';
import {outsideSpeakerAppearances} from './story-outside-speakers.mjs';
import {resolveOutsideWikidata,outsideWikidataRequest,OUTSIDE_WIKIDATA_LIMITS} from './outside-wikidata-source.mjs';
import {leftJoinSources} from './source-storage.mjs';
const DAY=86400_000;
// A speaker last heard from months ago is unlikely to change; new appearances still reopen the read.
const settledDelay=(appearances,now)=>appearances.length&&appearances.every(a=>Date.parse(a.date)<=now-90*DAY)?90*DAY:7*DAY;
export const OUTSIDE_WIKIDATA_POLICY='unique-human-politician-or-office-v2';
const generationOf=s=>s.get('working')?.generation||s.get('active');
const dueSql=db=>{const {join,row}=leftJoinSources(db,'s',s=>`${s}.generation=o.generation AND ${s}.key='wikidata:person:'||o.person`);return `SELECT DISTINCT o.person FROM outside_contributions o ${join}
 WHERE o.generation=? AND o.date<=? AND json_extract(o.body,'$.term')=10 AND (COALESCE(json_extract(s.body,'$.nextRead'),0)<=? OR COALESCE(json_extract(s.body,'$.policy'),'')<>? OR o.date>substr(${row}.fetched_at,1,10) OR json_extract(s.body,'$.inputs')<>(SELECT COUNT(*) FROM outside_contributions c WHERE c.generation=o.generation AND c.person=o.person AND c.date<=? AND json_extract(c.body,'$.term')=10)) ORDER BY o.person LIMIT 1`;};
export function outsideWikidataDue(store,now){const g=generationOf(store);return Boolean(g&&store.db.prepare(dueSql(store.db)).get(g,brusselsDay(now),now,OUTSIDE_WIKIDATA_POLICY,brusselsDay(now)));}
export async function collectOutsideWikidata(worker,{request=outsideWikidataRequest}={}){
 const s=worker.store,generation=generationOf(s),now=worker.clock();if(!generation||worker.budget-worker.requests<OUTSIDE_WIKIDATA_LIMITS.names+2||worker.controller.signal.aborted)return false;
 s.assertWriter();const row=s.db.prepare(dueSql(s.db)).get(generation,brusselsDay(now),now,OUTSIDE_WIKIDATA_POLICY,brusselsDay(now));if(!row)return false;
 const personId=row.person,prior=s.source(generation,'wikidata:person:'+personId)?.work;
 const appearances=outsideSpeakerAppearances(s,generation,personId).filter(a=>a.term===10&&a.date<=brusselsDay(now));
 const pending=new Set(resolveOutsideSpeaker(personId,appearances).unavailable),names=[...new Map(appearances.filter(a=>pending.has(a.id)&&a.header?.name).map(a=>[normalizeOutsideName(a.header.name),a.header.name])).values()];
 const save=value=>{s.putSource(generation,'wikidata:person:'+personId,'wikidata-person',value,value.fetchedAt);s.set('storyProjectionDirty',true);};
 // Any change in the contribution count reopens a settled read, including older speeches added later.
 const inputs=s.db.prepare("SELECT COUNT(*) n FROM outside_contributions WHERE generation=? AND person=? AND date<=? AND json_extract(body,'$.term')=10").get(generation,personId,brusselsDay(now)).n;
 const common={inputs,policy:OUTSIDE_WIKIDATA_POLICY,personId,names:names.map(normalizeOutsideName),fetchedAt:new Date(now).toISOString()};
 if(!pending.size){save({...common,status:'not-needed',candidates:[],nextRead:now+settledDelay(appearances,now)});return true;}
 // An unresolved EP name is an input gap, never a known empty candidate set.
 if(!names.length||names.length>OUTSIDE_WIKIDATA_LIMITS.names){save({...common,status:'unavailable',reason:'ep-name-unavailable',nextRead:now+7*DAY});return true;}
 save({...common,status:'unavailable',reason:'pending-read',nextRead:now+60_000});
 const sources=[];
 try{
  const result=await resolveOutsideWikidata(names,{signal:worker.controller.signal,request:async(url,options)=>{
   if(worker.requests>=worker.budget||worker.runDeadline&&worker.monotonic()>=worker.runDeadline)throw Error('Wikidata background budget exhausted.');worker.requests++;const r=await request(url,options);sources.push({url:r.url,fetchedAt:r.fetchedAt});return r;
  }});worker.controller.signal.throwIfAborted();s.assertWriter();save({...common,...result,nextRead:now+(['available','none'].includes(result.status)?settledDelay(appearances,now):7*DAY)});
 }catch(error){if(worker.controller.signal.aborted)throw error;s.assertWriter();const attempts=(prior?.attempts||0)+1,delay=Math.max(Math.min(7*DAY,60_000*2**Math.min(attempts-1,13)),(Number(error.retryAfter)||0)*1000,(Number(error.retryAt)||now)-now);save({...common,status:'unavailable',candidates:[],sources,urls:sources.map(r=>r.url),reason:String(error.message).slice(0,160),attempts,nextRead:now+delay});}
 return true;
}
