import test from 'node:test';import assert from 'node:assert/strict';
import {VotePeriods} from './vote-periods.mjs';
import {runWithRequestSignal} from './request-budget.mjs';
import {DatabaseSync} from 'node:sqlite';
import {gzipSync} from 'node:zlib';
import {prepareSittingSnapshots,SittingSnapshotReader,SittingSnapshotHints,SITTING_CALENDAR_VERSION} from './sitting-snapshot-store.mjs';
const NOW=Date.parse('2026-10-19T12:00:00Z');
const meeting=(date,patch={})=>({id:'https://data.europarl.europa.eu/eli/dl/event/MTG-PL-'+date,activity_id:'MTG-PL-'+date,activity_date:date,had_activity_type:'def/ep-activities/PLENARY_SITTING',...patch});
// Locations are resolved from the sitting locality reference.
const located=(date,locality)=>meeting(date,{hasLocality:locality});

test('upstream admission pressure serves a bounded last good calendar with stale partial evidence, then recovers',async()=>{
 let now=NOW,busy=false;
 const {service}=setup({rows:{2026:[meeting('2026-10-06')]}});
 service.clock=service.reader.clock=()=>now;
 const request=service.reader.request;
 service.reader.request=(...args)=>busy?Promise.reject(Object.assign(new Error('Rate limited'),{code:'upstream_busy',status:503})):request(...args);
 const good=await service.query();assert.equal(good.version,4);
 now+=60_001;busy=true;
 const saved=await service.query();assert.deepEqual(saved.weeks,good.weeks);assert.equal(saved.coverage.status,'partial');
 assert(saved.coverage.years.every(year=>year.state==='partial'&&year.error.code==='upstream_busy'&&year.sources.every(source=>source.stale&&source.refreshError==='Rate limited')));
 assert.equal(saved.coverage.years[2].sources[0].fetchedAt,good.coverage.years[2].sources[0].fetchedAt);
 assert.equal(saved.coverage.years[2].sources[0].contentHash,good.coverage.years[2].sources[0].contentHash);
 saved.weeks.length=0;
 assert.deepEqual((await service.query()).weeks,good.weeks,'callers cannot mutate the retained observation');
 now=NOW+24*60*60_000;await assert.rejects(service.query(),error=>error.code==='upstream_busy','fallback does not renew its own age');
 busy=false;assert.equal((await service.query()).coverage.status,'complete');
});

test('a calendar fallback cannot hide cold, partial, stale, timed-out or cancelled reads',async()=>{
 const busy=Object.assign(new Error('Busy'),{code:'upstream_busy'});
 const cold=new VotePeriods({meetings:{catalogue:async()=>{throw busy;}}});
 await assert.rejects(cold.query(),error=>error===busy);
 for(const stale of [false,true]){
   const {service}=setup({rows:{2026:[meeting('2026-10-06')]},...(stale?{extra:{stale:true}}:{fail:{2025:true}})});
   await service.query();service.reader.catalogue=async()=>{throw busy;};
   await assert.rejects(service.query(),error=>error===busy);
 }
 const {service}=setup({rows:{2026:[meeting('2026-10-06')]}});await service.query();
 for(const code of ['request_timeout','request_cancelled','odp_unavailable']){
   const error=Object.assign(new Error(code),{code});service.reader.catalogue=async()=>{throw error;};
   await assert.rejects(service.query(),value=>value===error);
 }
 const controller=new AbortController(),cancelled=Object.assign(new Error('Cancelled'),{code:'request_cancelled'});
 service.reader.catalogue=async()=>{controller.abort(cancelled);throw busy;};
 await assert.rejects(runWithRequestSignal(controller.signal,()=>service.query()),error=>error===cancelled);
});

test('a cold process can use an expired complete calendar on disk during a rate limit or upstream failure',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 prepareSittingSnapshots({db,assertWriter(){},set(){}});
 const hints=new SittingSnapshotHints(),snapshots=new SittingSnapshotReader({db,clock:()=>NOW,hints});
 const {service}=setup({rows:{2026:[meeting('2026-10-06'),meeting('2026-10-20')]}});
 const rows=await Promise.all([2024,2025,2026].map(year=>service.reader.year(year)));
 const insert=db.prepare('INSERT OR REPLACE INTO sitting_snapshots (kind,version,id,complete,next_check,body) VALUES (?,?,?,?,?,?)');
 for(const row of rows)insert.run('calendar',SITTING_CALENDAR_VERSION,String(row.coverage.year),1,row.coverage.year===2026?NOW:NOW+1,gzipSync(JSON.stringify(row)));
 const busy=Object.assign(new Error('Rate limited'),{code:'upstream_busy',status:503});
 const upstream=Object.assign(new Error('Parliament data is unavailable (500). Please try again.'),{code:'odp_unavailable',upstreamStatus:500,status:502});
 function cold(error){
   const service=new VotePeriods({clock:()=>NOW,request:async()=>{throw error;}});
   service.reader.snapshots=snapshots;
   return service;
 }
 for(const error of [busy,upstream]){
   const retained=await cold(error).query();
   assert.equal(retained.coverage.status,'partial');
   assert.equal(retained.coverage.years[2].error.code,error.code);
   assert.deepEqual(retained.coverage.years[2].sources,[{...rows[2].coverage.sources[0],stale:true,refreshError:error.message}]);
   assert.equal(retained.weeks[0].sittings[0].sittingId,'MTG-PL-2026-10-06');
   assert.equal(retained.upcoming[0].sittings[0].sittingId,'MTG-PL-2026-10-20');
 }
 assert(hints.drain().some(hint=>hint.kind==='calendar'&&hint.id==='2026'));
 const wrongYear={...rows[2],nodes:[meeting('2025-10-06')]};
 insert.run('calendar',SITTING_CALENDAR_VERSION,'2026',1,NOW,gzipSync(JSON.stringify(wrongYear)));
 await assert.rejects(cold(busy).query(),error=>error===busy);
 db.prepare("DELETE FROM sitting_snapshots WHERE kind='calendar' AND id='2026'").run();
 await assert.rejects(cold(busy).query(),error=>error===busy&&error.status===503);
});
function setup({rows={},fail={},extra={},limits={}}={}){const calls=[];const service=new VotePeriods({clock:()=>NOW,limits,request:async(endpoint,params)=>{assert.equal(endpoint,'/meetings');calls.push({...params});if(fail[params.year])throw new Error('Calendar source unavailable');return {url:'https://data.europarl.europa.eu/api/v2/meetings?'+new URLSearchParams(params),fetchedAt:NOW,payload:{data:(rows[params.year]||[]).slice(params.offset,params.offset+params.limit)},...extra};}});return {service,calls};}
test('calendar explicitly scans every current-term year and groups only exact held sitting identities',async()=>{
 const {service,calls}=setup({rows:{2024:[meeting('2024-07-15'),meeting('2024-07-16')],2025:[meeting('2025-12-18')],2026:[meeting('2026-10-06'),meeting('2026-10-08'),located('2026-10-20','http://publications.europa.eu/resource/authority/place/BEL_BRU'),meeting('2026-10-09',{had_activity_type:'OTHER'})]}});
 const data=await service.query();assert.deepEqual(calls.map(c=>c.year),[2024,2025,2026]);assert.equal(data.coverage.status,'complete');
 assert.deepEqual(data.weeks.map(w=>w.week),['2026-10-05','2025-12-15','2024-07-15']);assert.deepEqual(data.weeks[0].sittings.map(s=>s.date),['2026-10-06','2026-10-08']);
 assert.deepEqual(data.upcoming,[{week:'2026-10-19',sittings:[{sittingId:'MTG-PL-2026-10-20',date:'2026-10-20',location:'Brussels'}]}],'future sittings are listed separately from held vote weeks, with their locality');
 const withCity=await setup({rows:{2026:[located('2026-10-20','http://publications.europa.eu/resource/authority/place/FRA_SXB')]}}).service.query();
 assert.deepEqual(withCity.upcoming[0].sittings,[{sittingId:'MTG-PL-2026-10-20',date:'2026-10-20',location:'Strasbourg'}],'upcoming sittings carry their city');
 assert.deepEqual(data.weeks.at(-1).sittings.map(s=>s.date),['2024-07-16']);assert.equal(data.coverage.years.length,3);assert(data.coverage.years.every(y=>y.sources[0].contentHash&&y.sources[0].fetchedAt));
 await service.query();assert.equal(calls.length,3);assert.throws(()=>service.query(new URLSearchParams('week=latest')),e=>e.status===400);
});
test('an unavailable year does not stop later years or hide their known sittings',async()=>{
 const {service}=setup({rows:{2026:[meeting('2026-10-06')]},fail:{2025:true}});const data=await service.query();assert.equal(data.coverage.status,'partial');assert.equal(data.coverage.years[1].state,'unavailable');assert(data.coverage.years[1].error);assert.equal(data.weeks[0].week,'2026-10-05');
});
test('page and byte budgets remain explicit per year, with all years represented',async()=>{
 for(const limits of [{pageSize:1,cataloguePages:1},{periodBytes:1},{pageSize:2,maxRows:1}]){const {service}=setup({limits,rows:{2024:[meeting('2024-07-16'),meeting('2024-07-17')],2026:[meeting('2026-10-06')]}});const data=await service.query();assert.equal(data.coverage.years.length,3);assert.notEqual(data.coverage.status,'complete');assert(data.coverage.years.some(y=>['page-budget','row-budget'].includes(y.stopReason)||y.error?.code==='vote_source_size'||y.error?.code==='vote_period_budget'));}
});
test('unavailable calendar stays unavailable, and stale or errored source metadata is retained',async()=>{
 const missing=await setup({fail:{2024:true,2025:true,2026:true}}).service.query();assert.equal(missing.coverage.status,'unavailable');assert.deepEqual(missing.weeks,[]);
 const {service,calls}=setup({rows:{2026:[meeting('2026-10-06')]},extra:{stale:true,refreshInProgress:true,refreshError:{message:'Refresh failed'}}});const data=await service.query();const source=data.coverage.years[2].sources[0];assert.equal(source.stale,true);assert.equal(source.refreshInProgress,true);assert.equal(source.refreshError.message,'Refresh failed');await service.query();assert.equal(calls.length,6,'transient source evidence is not pinned in an assembled cache');
});
test('invalid sitting identity is withheld with partial coverage',async()=>{
 const {service}=setup({rows:{2026:[meeting('2026-10-06',{activity_id:'MTG-PL-2026-10-07'}),meeting('2026-10-08')]}});const data=await service.query();assert.equal(data.coverage.status,'partial');assert.equal(data.coverage.years[2].error.code,'vote_sitting_identity');assert.deepEqual(data.weeks[0].sittings.map(s=>s.date),['2026-10-08']);
});

test('a sitting returned under the wrong year is withheld and cannot establish complete coverage',async()=>{
 const {service}=setup({rows:{2024:[meeting('2026-10-06')]}});const data=await service.query();assert.equal(data.coverage.status,'partial');assert.equal(data.coverage.years[0].stopReason,'identity');assert.deepEqual(data.weeks,[]);
});


test('earlier years cannot consume a later year’s byte budget',async()=>{
 const rows={2024:[meeting('2024-07-16')],2025:[meeting('2025-07-16')],2026:[meeting('2026-10-06')]};
 const perYearBytes=Math.max(...Object.values(rows).map(data=>Buffer.byteLength(JSON.stringify({data}))));
 const {service,calls}=setup({rows,limits:{periodBytes:perYearBytes}});
 const data=await service.query();
 assert.equal(data.coverage.status,'complete');assert(data.coverage.years.every(year=>year.state==='complete'));
 assert.deepEqual(data.weeks.map(week=>week.week),['2026-10-05','2025-07-14','2024-07-15']);
 assert.deepEqual(calls.map(call=>call.year),[2024,2025,2026]);
});

 test('sitting cities come only from exact public place authority identifiers',async()=>{
 const {service}=setup({rows:{2026:[meeting('2026-10-06',{hasLocality:'http://publications.europa.eu/resource/authority/place/FRA_SXB'}),meeting('2026-10-07',{hasLocality:'http://publications.europa.eu/resource/authority/place/BEL_BRU'}),meeting('2026-10-08')]}});
 const result=await service.query();
 assert.deepEqual(result.weeks[0].sittings.map(s=>s.location),['Strasbourg','Brussels',null]);
 });

test('calendarYearWithFallback preserves live partial dates when retained fallback exceeds decode budget',async()=>{
 const {calendarYearWithFallback}=await import('./vote-periods.mjs');
 const {SnapshotDecodeBudgetError}=await import('./sitting-snapshot-store.mjs');
 const live={nodes:[meeting('2026-10-06')],coverage:{year:2026,state:'partial',pages:1,rows:1,stopReason:'error',error:{code:'odp_unavailable',message:'500'},sources:[]},bytes:100};
 const result=await calendarYearWithFallback(2026,async()=>live,{readLastGood:()=>{throw new SnapshotDecodeBudgetError('over budget');}});
 assert.deepEqual(result,live);
});

test('calendar fallback rejects stale retained year when page 1 changed before page 2 hit upstream_busy',async()=>{
 const {calendarYearWithFallback}=await import('./vote-periods.mjs');
 const {MeetingsReader}=await import('./meetings-reader.mjs');
 const {HttpError}=await import('./http-utils.mjs');
 const busy=Object.assign(new HttpError(503,'upstream_busy','Rate limited'),{retryAfter:30});
 const original=meeting('2026-10-06',{consists_of:['eli/dl/event/MTG-PL-2026-10-06-VOT-ITM-1']});
 const changed=meeting('2026-10-06',{consists_of:['eli/dl/event/MTG-PL-2026-10-06-VOT-ITM-2']});
 const saved={nodes:[original],coverage:{year:2026,state:'complete',pages:1,rows:1,stopReason:'end',error:null,sources:[{url:'https://data.europarl.europa.eu/api/v2/meetings?year=2026',fetchedAt:'2026-10-06T12:00:00Z',contentHash:'a'.repeat(64),stale:false,refreshInProgress:false,refreshError:null}]}};
 const reader=new MeetingsReader({clock:()=>Date.parse('2026-10-07T12:00:00Z'),snapshots:null,limits:{pageSize:1,cacheMs:0},request:async(_endpoint,params)=>{
  if(params.offset>0)throw busy;
  return {url:'https://data.europarl.europa.eu/api/v2/meetings?year=2026&limit=1&offset=0',fetchedAt:'2026-10-07T12:00:00Z',payload:{data:[changed]}};
 }});
 await assert.rejects(()=>calendarYearWithFallback(2026,onPartial=>reader.year(2026,{onPartial}),{readLastGood:()=>saved}),err=>err.code==='upstream_busy');

 const badIdentity={...original,activity_date:'2026-10-09'};
 const badReader=new MeetingsReader({clock:()=>Date.parse('2026-10-07T12:00:00Z'),snapshots:null,limits:{pageSize:1,cacheMs:0},request:async(_endpoint,params)=>{
  if(params.offset>0)throw busy;
  return {url:'https://data.europarl.europa.eu/api/v2/meetings?year=2026&limit=1&offset=0',fetchedAt:'2026-10-07T12:00:00Z',payload:{data:[badIdentity]}};
 }});
 await assert.rejects(()=>calendarYearWithFallback(2026,onPartial=>badReader.year(2026,{onPartial}),{readLastGood:()=>saved}),err=>err.code==='upstream_busy');
});
