import {brusselsDay} from './analysis-period.mjs';
import {normalizeOutsideName,resolveOutsideSpeaker} from './outside-speaker-country.mjs';
import {outsideSpeakerAppearances} from './story-outside-speakers.mjs';
import {resolveOutsideWikidata,outsideWikidataRequest,OUTSIDE_WIKIDATA_LIMITS} from './outside-wikidata-source.mjs';
import {leftJoinSources} from './source-storage.mjs';
import {fastReadsReady} from './fast-read-projections.mjs';
const DAY=86400_000;
// A speaker last heard from months ago is unlikely to change; new appearances still reopen the read.
const settledDelay=(appearances,now)=>appearances.length&&appearances.every(a=>Date.parse(a.date)<=now-90*DAY)?90*DAY:7*DAY;
export const OUTSIDE_WIKIDATA_POLICY='unique-human-politician-or-office-v2';
const generationOf=s=>s.get('working')?.generation||s.get('active');
// The compact directory rows carry the term as a column, so counting them does
// not parse whole speech bodies. They hold every contribution once ready.
function appearancesSql(store,generation){
 const projected=fastReadsReady(store,generation,'outside');
 return `SELECT generation,person,MAX(date) latest,COUNT(*) inputs FROM ${projected?'outside_directory_reads':'outside_contributions'}
   WHERE generation=? AND date<=? AND ${projected?'term':"json_extract(body,'$.term')"}=10
   GROUP BY generation,person`;
}
// The first due person in identifier order, else the person whose retry comes
// first. Also return the earliest pending retry so any cached selection expires
// before a lexically earlier speaker becomes due.
function selectPerson(store,generation,now) {
 const {db}=store,{join,row}=leftJoinSources(db,'s',s=>`${s}.generation=o.generation AND ${s}.key='wikidata:person:'||o.person`);
 // A historical backfill changes the count even when the latest appearance stays put.
 return db.prepare(`WITH appearances AS (
   ${appearancesSql(store,generation)}
 ), people AS MATERIALIZED (SELECT o.person,o.inputs,COALESCE(json_extract(s.body,'$.nextRead'),0) nextRead,
   COALESCE(json_extract(s.body,'$.nextRead'),0)<=?
    OR COALESCE(json_extract(s.body,'$.policy'),'')<>?
    OR COALESCE(o.latest>substr(${row}.fetched_at,1,10),0)
    OR COALESCE(json_extract(s.body,'$.inputs')<>o.inputs,0) due
   FROM appearances o ${join})
 SELECT person,inputs,nextRead,due,(SELECT MIN(nextRead) FROM people WHERE NOT due) nextRetry FROM people
 ORDER BY due DESC,CASE WHEN due THEN 0 ELSE nextRead END,person LIMIT 1`).get(generation,brusselsDay(now),now,OUTSIDE_WIKIDATA_POLICY)||null;
}
// Commits by other connections move this counter; the caller's own do not.
const otherCommits=db=>db.prepare('PRAGMA data_version').get().data_version;
export function outsideWikidataSelection(store,now){
 const generation=generationOf(store);if(!generation)return null;
 const version=otherCommits(store.db),first=selectPerson(store,generation,now);
 return {generation,version,now,day:brusselsDay(now),until:first?.nextRetry??Infinity,row:first?.due?{person:first.person,inputs:first.inputs}:null};
}
export function outsideWikidataDue(store,now){return Boolean(outsideWikidataSelection(store,now)?.row);}
// The scheduler's due check leaves its selection on the worker for one collector
// turn. Only ordinary tasks and this collector write its inputs on the worker's
// connection, and collector-dispatch drops the selection around both.
function turnSelection(worker,generation,now){
 const s=worker.store,kept=worker.outsideWikidataTurn;worker.outsideWikidataTurn=null;
 return kept&&kept.generation===generation&&now>=kept.now&&now<kept.until&&kept.day===brusselsDay(now)&&kept.version===otherCommits(s.db)?kept:outsideWikidataSelection(s,now);
}
export async function collectOutsideWikidata(worker,{request=outsideWikidataRequest}={}){
 const s=worker.store,generation=generationOf(s),now=worker.clock();if(!generation||worker.budget-worker.requests<OUTSIDE_WIKIDATA_LIMITS.names+2||worker.controller.signal.aborted)return false;
 s.assertWriter();const row=turnSelection(worker,generation,now)?.row;if(!row)return false;
 const personId=row.person,prior=s.source(generation,'wikidata:person:'+personId)?.work;
 const appearances=outsideSpeakerAppearances(s,generation,personId).filter(a=>a.term===10&&a.date<=brusselsDay(now));
 const pending=new Set(resolveOutsideSpeaker(personId,appearances).unavailable),names=[...new Map(appearances.filter(a=>pending.has(a.id)&&a.header?.name).map(a=>[normalizeOutsideName(a.header.name),a.header.name])).values()];
 const save=value=>{s.putSource(generation,'wikidata:person:'+personId,'wikidata-person',value,value.fetchedAt);s.set('storyProjectionDirty',true);};
 const common={inputs:row.inputs,policy:OUTSIDE_WIKIDATA_POLICY,personId,names:names.map(normalizeOutsideName),fetchedAt:new Date(now).toISOString()};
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
