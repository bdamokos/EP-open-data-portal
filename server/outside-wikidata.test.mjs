import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ActivityStore} from './activity-index-store.mjs';
import {collectOutsideWikidata,outsideWikidataDue,outsideWikidataSelection,OUTSIDE_WIKIDATA_POLICY} from './outside-wikidata-collector.mjs';
import {ActivityWorker} from './activity-index-worker.mjs';
import {dispatchCollector,ordinaryCollectorTurn} from './collector-dispatch.mjs';
import {backfillFastReads,fastReadsReady} from './fast-read-projections.mjs';
import {brusselsDay} from './analysis-period.mjs';
import {outsideNameSearchUrl,outsideNamesUrl,outsideEvidenceQuery,outsideWikidataUrl,outsideWikidataRequest,resolveOutsideWikidata,outsideCandidateEvidence,OUTSIDE_WIKIDATA_LIMITS} from './outside-wikidata-source.mjs';
import {projectOutsideSpeakers,readOutsideSpeakers,outsideSpeakerCoverage} from './story-outside-speakers.mjs';
import {storyTables} from './story-facts-storage.mjs';
const now=Date.parse('2026-11-03T08:00Z'),stamp=new Date(now).toISOString(),DAY=86400_000;
const u=value=>({type:'uri',value}),l=value=>({type:'literal',value}),item=u('http://www.wikidata.org/entity/Q1');
const facts=[{item,kind:l('human')},{item,kind:l('occupation'),occupation:u('http://www.wikidata.org/entity/Q82955'),politician:l('true')},{item,kind:l('citizenship'),citizenship:u('http://www.wikidata.org/entity/Q184'),citizenshipCode:l('BLR')}];
function fakeSource({total=1,continued=false,fuzzy=false,fail}={}){const calls=[];return {calls,request:async url=>{calls.push(url);if(fail)throw fail;const q=new URL(url).searchParams;const body=q.get('list')==='search'?{...(continued?{continue:{sroffset:50}}:{}),query:{searchinfo:{totalhits:total},search:[{title:'Q1'}]}}:q.get('action')==='wbgetentities'?{entities:{Q1:{id:'Q1',lastrevid:123,labels:{en:{language:'en',value:fuzzy?'Example Speeker':'Example Speaker'}},aliases:{}}}}:{results:{bindings:facts}};return {body,url,fetchedAt:stamp};}};}
async function fixture(t){const dir=await mkdtemp(path.join(tmpdir(),'outside-wikidata-')),store=new ActivityStore(dir,{clock:()=>now,initializeIndexes:true});store.acquire();store.set('active',1);storyTables(store.db);t.after(async()=>{store.close();await rm(dir,{force:true,recursive:true});});return store;}
function add(store,person='1',role='Guest speaker',date='2026-02-24'){
 const id='MTG-PL-'+date+'-OTH-'+person,parent='MTG-PL-'+date+'-PVCRE-ITM-8';store.db.prepare('INSERT INTO outside_contributions VALUES (?,?,?,?,?)').run(1,id,person,date,JSON.stringify({id,personId:person,term:10,date,header:{name:'Example Speaker',role},parentIds:[parent]}));store.putSource(1,'outside:agenda:'+parent,'outside-agenda',{id:parent,date,titles:{en:'Address on Ukraine'},source:{url:'https://data.europarl.europa.eu/api/v2/events/'+parent,fetchedAt:stamp}},stamp);
}
const worker=store=>({store,clock:()=>now,requests:0,budget:20,controller:new AbortController()});
test('bounded phrase discovery ignores ranking and verifies exact returned labels, humans and occupation',async()=>{
 const fake=fakeSource(),r=await resolveOutsideWikidata(['Example Speaker'],{request:fake.request});assert.equal(r.status,'available');assert.equal(r.candidates[0].human,true);assert.equal(r.candidates[0].politician,true);assert.equal(r.candidates[0].revision,123);assert.equal(r.candidates[0].citizenships[0].country,'BLR');assert.equal(fake.calls.length,3);assert.match(new URL(fake.calls[0]).searchParams.get('srsearch'),/inlabel:"Example Speaker"/);
 const fuzzy=fakeSource({fuzzy:true});assert.equal((await resolveOutsideWikidata(['Example Speaker'],{request:fuzzy.request})).status,'none');assert.equal(fuzzy.calls.length,2,'a search hit alone cannot establish identity');
});
test('search continuation, absent totals and candidate caps are explicit unavailable inputs',async()=>{
 for(const options of [{total:51},{continued:true},{total:undefined}]){const fake=fakeSource(options);if(options.total===undefined)fake.request=async url=>({body:{query:{search:[{title:'Q1'}]}},url,fetchedAt:stamp});await assert.rejects(resolveOutsideWikidata(['Example Speaker'],{request:fake.request}),/incomplete|cap/);}
 assert.throws(()=>outsideNamesUrl(['Q1) SERVICE <https://example.com>']),/Invalid/);assert.throws(()=>outsideEvidenceQuery([]),/Invalid/);assert.match(outsideEvidenceQuery(['Q1']),/VALUES \?item/);assert.match(outsideEvidenceQuery(['Q1']),/LIMIT 1001$/);assert.equal(new URL(outsideNameSearchUrl('Name" OR *')).searchParams.get('srlimit'),'50');
});
test('unknown jurisdiction is retained as unknown without corrupting an exact-human observation',()=>{
 const discovery=[{item,key:l('example speaker'),value:l('Example Speaker'),property:u('http://www.w3.org/2000/01/rdf-schema#label')}];
 const position={item,kind:l('position'),position:u('http://www.wikidata.org/entity/Q2'),statement:u('http://www.wikidata.org/entity/statement/q1-123-abc'),jurisdiction:u('http://www.wikidata.org/.well-known/genid/abc123'),international:l('false')};
 const [c]=outsideCandidateEvidence(discovery,[...facts,position]);assert.equal(c.positions[0].hasJurisdiction,true);assert.deepEqual(c.positions[0].jurisdictions,[]);assert(c.human);
 assert.throws(()=>outsideCandidateEvidence(discovery,[...facts,{...position,international:undefined}]),/Invalid office evidence/);
});
test('a recent speaker is re-read weekly',async t=>{
 const store=await fixture(t);add(store,'1','Guest speaker','2026-10-20');await collectOutsideWikidata(worker(store),{request:fakeSource().request});
 assert.equal(store.source(1,'wikidata:person:1').work.nextRead,now+7*DAY);
});
test('collector caches per person for seven days and counts each admitted request against its run budget',async t=>{
 const store=await fixture(t);add(store);const fake=fakeSource(),w=worker(store);assert(outsideWikidataDue(store,now));await collectOutsideWikidata(w,{request:fake.request});const saved=store.source(1,'wikidata:person:1').work;assert.equal(saved.status,'available');assert.equal(saved.nextRead,now+90*DAY,'a speaker last heard from months ago settles');assert.equal(saved.candidates[0].qid,'Q1');assert.equal(w.requests,3);assert(!outsideWikidataDue(store,now));assert(!outsideWikidataDue(store,now+7*DAY));assert(outsideWikidataDue(store,now+90*DAY));assert(store.get('storyProjectionDirty'));
});
test('an older contribution added after a settled read reopens it',async t=>{
 const store=await fixture(t);add(store);await collectOutsideWikidata(worker(store),{request:fakeSource().request});
 assert(!outsideWikidataDue(store,now+DAY));
 add(store,'1','Guest speaker','2025-03-10');
 assert(outsideWikidataDue(store,now+DAY),'the new appearance changes the read inputs');
});
test('option A and institutional/international speakers consume no Wikidata requests',async t=>{
 const store=await fixture(t);add(store,'1','President of Ukraine');add(store,'2','Special Adviser to the President of the European Commission');add(store,'3','President-in-Office of the Council');add(store,'4','President of the UN General Assembly');const w=worker(store);for(let i=0;i<4;i++)await collectOutsideWikidata(w,{request:()=>assert.fail('excluded or option-A speaker queried')});assert.equal(w.requests,0);assert(!outsideWikidataDue(store,now));
});
test('unavailable/maxlag replaces stale candidate data, backs off and withholds the quarter',async t=>{
 const store=await fixture(t);add(store);store.putSource(1,'outside:state','outside-state',{},stamp);const fake=fakeSource({fail:Object.assign(Error('Wikidata maxlag'),{retryAfter:600})}),w=worker(store);await collectOutsideWikidata(w,{request:fake.request});const saved=store.source(1,'wikidata:person:1').work;assert.equal(saved.status,'unavailable');assert.equal(saved.nextRead,now+600_000);await projectOutsideSpeakers(store,2,1);assert.deepEqual(readOutsideSpeakers(store,2,{scope:'map',zoom:'world',period:'2026-Q1'},'world'),[]);assert.deepEqual(outsideSpeakerCoverage(store,2).wikidataUnavailablePeriods,['2026-Q1']);
});
test('projection discloses ambiguity in diagnostics and retains the cached matching evidence',async t=>{
 const store=await fixture(t);add(store);store.putSource(1,'outside:state','outside-state',{},stamp);const fake=fakeSource(),r=await resolveOutsideWikidata(['Example Speaker'],{request:fake.request});store.putSource(1,'wikidata:person:1','wikidata-person',r,stamp);await projectOutsideSpeakers(store,2,1);let rows=readOutsideSpeakers(store,2,{scope:'map',zoom:'world',period:'2026-Q1'},'world');assert.equal(rows[0].country,'BLR');assert.equal(rows[0].wikidata.qid,'Q1');assert.equal(rows[0].wikidata.fetchedAt,stamp);
 r.candidates.push({...r.candidates[0],qid:'Q2'});store.putSource(1,'wikidata:person:1','wikidata-person',r,stamp);await projectOutsideSpeakers(store,3,1);assert.equal(outsideSpeakerCoverage(store,3).wikidataDiagnostics[0].status,'ambiguous');assert.deepEqual(readOutsideSpeakers(store,3,{scope:'map',zoom:'world',period:'2026-Q1'},'world'),[]);
});
test('future rows and insufficient budgets cannot start discovery',async t=>{
 const store=await fixture(t);add(store,'1','Guest speaker','2026-12-01');assert.equal(outsideWikidataDue(store,now),false);add(store,'2');const w=worker(store);w.budget=1;assert.equal(await collectOutsideWikidata(w,{request:()=>assert.fail('budget exceeded')}),false);
});
test('streaming byte cap cancels an oversized response and the source admits only one request at a time',async()=>{
 let cancelled=false;await assert.rejects(outsideWikidataRequest(outsideNameSearchUrl('Example Speaker'),{fetchImpl:async()=>({ok:true,status:200,headers:new Headers({'content-type':'application/json'}),body:new ReadableStream({pull(c){c.enqueue(new Uint8Array(OUTSIDE_WIKIDATA_LIMITS.bytes+1));},cancel(){cancelled=true;}})})}),/size cap/);assert(cancelled);
 let active=0,max=0;const fetchImpl=async()=>{active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,5));active--;return Response.json({query:{searchinfo:{totalhits:0},search:[]}});};await Promise.all([1,2].map(()=>outsideWikidataRequest(outsideNameSearchUrl('Example Speaker'),{fetchImpl})));assert.equal(max,1);
 await assert.rejects(outsideWikidataRequest('https://example.com/api'),/Unsupported/);
});
test('full qualifier precision and unknown ends survive parser to matcher',async()=>{
 const {matchOutsideName}=await import('./outside-speaker-country.mjs');
 const discovery=[{item,key:l('example speaker'),value:l('Example Speaker'),property:u('http://www.w3.org/2000/01/rdf-schema#label')}];
 const position={item,kind:l('position'),position:u('http://www.wikidata.org/entity/Q2'),statement:u('http://www.wikidata.org/entity/statement/Q1-123-abc'),international:l('false'),country:u('http://www.wikidata.org/entity/Q45'),countryCode:l('PRT')};
 const qualifier=(key,value,precision)=>({[key]:l(value),[key+'Full']:l(value),[key+'Precision']:l(String(precision)),[key+'Calendar']:u('http://www.wikidata.org/entity/Q1985727')});
 const match=(row,day)=>{const candidates=outsideCandidateEvidence(discovery,[...facts,{...position,...row}]);return matchOutsideName({date:day,header:{name:'Example Speaker'}},{status:'available',dateVersion:1,candidates});};
 for(const [precision,before,bound] of [[9,'2026-12-30','2026-12-31'],[10,'2026-01-30','2026-01-31']]){
  const row=qualifier('start','2026-01-01T00:00:00Z',precision);assert.equal(match(row,before).country,'BLR');assert.equal(match(row,bound).country,'PRT');assert.equal(match(row,'2026-01-21').basis,'wikidata-name-citizenship');
 }
 for(const [precision,bound,after] of [[9,'2026-01-01','2026-01-02'],[10,'2026-02-01','2026-02-02']]){
  const row={...qualifier('start','2020-01-01T00:00:00Z',11),...qualifier('end',precision===9?'2026-01-01T00:00:00Z':'2026-02-01T00:00:00Z',precision)};assert.equal(match(row,bound).country,'PRT');assert.equal(match(row,after).country,'BLR');
 }
 const started=qualifier('start','2020-01-01T00:00:00Z',11);
 assert.equal(match(started,'2026-01-21').country,'PRT','absent end is open');
 for(const end of [u('http://www.wikidata.org/.well-known/genid/abc123'),l('not a date')])assert.equal(match({...started,end},'2026-01-21').country,'BLR','unknown/invalid end cannot establish tenure');
 assert.equal(match({...started,...qualifier('end','not a date',11)},'2026-01-21').country,'BLR');
 const legacy={status:'available',candidates:outsideCandidateEvidence(discovery,[...facts,{...position,...started}])};assert.equal(matchOutsideName({date:'2026-01-21',header:{name:'Example Speaker'}},legacy).status,'unavailable','legacy precision-less cache is fenced');
 assert.match(outsideEvidenceQuery(['Q1']),/pqv:P580/);assert.match(outsideEvidenceQuery(['Q1']),/wikibase:timePrecision/);
});

for(const layout of ['legacy','shared'])test('Wikidata groups eligible appearances and dispatches in person order with '+layout+' sources',async t=>{
 const old=process.env.ACTIVITY_SOURCE_LAYOUT;
 t.after(()=>{if(old===undefined)delete process.env.ACTIVITY_SOURCE_LAYOUT;else process.env.ACTIVITY_SOURCE_LAYOUT=old;});
 process.env.ACTIVITY_SOURCE_LAYOUT=layout;
 const store=await fixture(t),due=(at=now)=>outsideWikidataDue(store,at);
 assert.equal(store.db.prepare("SELECT type FROM sqlite_schema WHERE name='sources'").get().type,layout==='shared'?'view':'table');
 const collect=()=>collectOutsideWikidata(worker(store),{request:fakeSource().request});
 const key='wikidata:person:10',saved=()=>store.source(1,key)?.work;
 const update=(patch,fetched=stamp)=>store.putSource(1,key,'wikidata-person',{...saved(),...patch},fetched);
 add(store,'10','Guest speaker','2026-11-05');
 add(store,'10','Guest speaker','2026-10-25');
 store.db.exec("UPDATE outside_contributions SET body=json_set(body,'$.term',9) WHERE date='2026-10-25'");
 store.db.exec("INSERT INTO outside_contributions SELECT 2,speech,person,date,json_set(body,'$.term',10) FROM outside_contributions");
 assert(!due(),'other terms, generations and future appearances are excluded');
 add(store,'2');add(store,'10');
 const prepare=t.mock.method(store.db,'prepare');
 assert(due(),'no saved source');
 const eligibility=prepare.mock.calls.map(call=>call.arguments[0]).find(sql=>sql.includes('FROM outside_contributions'));
 const plan=store.db.prepare('EXPLAIN QUERY PLAN '+eligibility).all();
 assert(!plan.some(row=>row.detail.includes('CORRELATED SCALAR SUBQUERY')));
 prepare.mock.restore();
 assert(await collect());
 assert.equal(saved().inputs,1);
 assert(!store.source(1,'wikidata:person:2'),'person order is lexical');
 assert(await collect());assert(!due());
 update({nextRead:now+1000});
 assert(!due(now+999));assert(due(now+1000));
 update({nextRead:now+DAY,policy:'obsolete'});
 assert(due(),'policy changed before retry');assert(await collect());assert(!due());
 add(store,'10','Guest speaker','2025-01-03');
 assert(due(),'historical input added');assert(await collect());assert.equal(saved().inputs,2);assert(!due());
 update({},'2026-02-23T12:00:00Z');
 assert(due(),'latest appearance is newer than fetch despite unchanged count');
 update({},'2026-02-24T00:00:00Z');
 assert(!due(),'same-day appearance is settled');
 assert(due(now+2*DAY),'future appearance is now eligible');
 store.db.exec("DELETE FROM outside_contributions WHERE person='10' AND generation=1 AND date='2025-01-03'");
 assert(due(),'historical input removed');
});
// The selection as first defined, over whole speech bodies.
function referencePerson(store,at) {
 return store.db.prepare(`SELECT o.person,o.inputs FROM (
   SELECT person,MAX(date) latest,COUNT(*) inputs FROM outside_contributions
   WHERE generation=1 AND date<=? AND json_extract(body,'$.term')=10 GROUP BY person
 ) o LEFT JOIN sources s ON s.generation=1 AND s.key='wikidata:person:'||o.person
 WHERE COALESCE(json_extract(s.body,'$.nextRead'),0)<=? OR COALESCE(json_extract(s.body,'$.policy'),'')<>?
   OR o.latest>substr(s.fetched_at,1,10) OR json_extract(s.body,'$.inputs')<>o.inputs
 ORDER BY o.person LIMIT 1`).get(brusselsDay(at),at,OUTSIDE_WIKIDATA_POLICY)||null;
}
const backfill=store=>{while(backfillFastReads(store,1)){/* every batch */}};
const selectionQueries=prepare=>prepare.mock.calls.map(call=>call.arguments[0]).filter(sql=>sql.includes('WITH appearances'));
async function layoutFixture(t,layout) {
 const old=process.env.ACTIVITY_SOURCE_LAYOUT;process.env.ACTIVITY_SOURCE_LAYOUT=layout;
 try{return await fixture(t);}finally{if(old===undefined)delete process.env.ACTIVITY_SOURCE_LAYOUT;else process.env.ACTIVITY_SOURCE_LAYOUT=old;}
}
const settle=(store,person,patch={},fetched=stamp)=>store.putSource(1,'wikidata:person:'+person,'wikidata-person',{policy:OUTSIDE_WIKIDATA_POLICY,inputs:1,nextRead:now+7*DAY,...patch},fetched);

for(const layout of ['legacy','shared'])test('the directory projection selects the same person as whole contributions with '+layout+' sources',async t=>{
 const store=await layoutFixture(t,layout);
 add(store,'2');add(store,'10');add(store,'10','Guest speaker','2025-03-10');add(store,'30','Guest speaker','2026-11-05');add(store,'40','Guest speaker','2026-10-30');
 // Another term and another generation never count.
 store.db.exec("INSERT INTO outside_contributions SELECT generation,speech||'-9','05',date,json_set(body,'$.term',9) FROM outside_contributions WHERE person='2'");
 store.db.exec("INSERT INTO outside_contributions SELECT 2,speech,'01',date,body FROM outside_contributions WHERE person='2'");
 backfill(store);assert(fastReadsReady(store,1,'outside'));
 const ready=value=>store.db.prepare("UPDATE fast_read_progress SET ready=? WHERE projection='outside' AND generation=1").run(value);
 const compare=label=>{for(const at of [now,now+1000,now+3*DAY,now+8*DAY,now+400*DAY]){
  const projected=outsideWikidataSelection(store,at);
  ready(0);const whole=outsideWikidataSelection(store,at);ready(1);
  const reference=referencePerson(store,at);
  assert.deepEqual({...projected,row:projected.row&&{...projected.row}},{...whole,row:whole.row&&{...whole.row}},label);
  assert.deepEqual(projected.row&&{...projected.row},reference&&{...reference},label);
 }return outsideWikidataSelection(store,now);};
 assert.deepEqual({...compare('no saved reads').row},{person:'10',inputs:2});
 settle(store,'10',{inputs:2});assert.deepEqual({...compare('first person settled').row},{person:'2',inputs:1});
 settle(store,'2',{nextRead:now+1000});settle(store,'40');
 const idle=compare('everyone settled');assert.equal(idle.row,null);assert.equal(idle.until,now+1000,'the earliest retry ends the empty result');
 settle(store,'10',{inputs:1});assert.equal(compare('count changed').row.person,'10');
 settle(store,'10',{inputs:2,policy:'obsolete'});assert.equal(compare('policy changed').row.person,'10');
 settle(store,'10',{inputs:2},'2026-02-23T12:00:00Z');assert.equal(compare('newer appearance').row.person,'10');
 store.db.exec("DELETE FROM outside_contributions WHERE generation=1 AND person='10'");assert.equal(compare('person removed').row,null);
 store.db.exec('DELETE FROM outside_contributions');assert.equal(compare('nobody').row,null);
});
test('the due check reads the term index once the projection is complete and whole contributions before',async t=>{
 const store=await fixture(t);for(let i=1;i<=40;i++)add(store,String(i));
 const select=()=>{const prepare=t.mock.method(store.db,'prepare');const selection=outsideWikidataSelection(store,now),[sql]=selectionQueries(prepare);prepare.mock.restore();return {person:selection.row?.person,sql};};
 // Rows exist from the insert trigger, but an unfinished backfill proves nothing.
 store.db.exec("DELETE FROM outside_directory_reads WHERE person='1'");
 for(const state of ['absent','partial']){
  if(state==='partial')backfillFastReads(store,1,5);
  store.db.exec("DELETE FROM outside_directory_reads WHERE person='1'");
  assert(!fastReadsReady(store,1,'outside'));const before=select();assert.match(before.sql,/FROM outside_contributions/,state);assert.equal(before.person,'1',state);
 }
 store.db.exec("DELETE FROM fast_read_progress WHERE projection='outside'");backfill(store);
 const after=select();assert.equal(after.person,'1');assert.match(after.sql,/FROM outside_directory_reads/);assert(!after.sql.includes('outside_contributions'));
 const plan=store.db.prepare('EXPLAIN QUERY PLAN '+after.sql).all().map(row=>row.detail).join('\n');
 assert.match(plan,/outside_directory_reads USING INDEX outside_read_term \(generation=\? AND term=\? AND date<\?\)/);
});
test('one dispatch turn evaluates the due selection once and re-reads it after any input change',async t=>{
 const store=await fixture(t);let at=now;add(store,'1');add(store,'2');settle(store,'1',{nextRead:now+60_000});settle(store,'2');store.release();
 const worker=new ActivityWorker(store,{clock:()=>at,budget:20});store.acquire();
 store.set('upcoming:next',now+30*DAY);store.set('lastSuccess',stamp);
 const none=async()=>false,options={topic:none,story:none,upcoming:none};
 const prepare=t.mock.method(store.db,'prepare');
 const evaluations=async(between=()=>{},{collected=false}={})=>{
  store.set('topicCollectorDispatch',{ordinary:0,next:'wikidata'});prepare.mock.resetCalls();
  worker.due();assert.equal(selectionQueries(prepare).length,1,'the scheduler always reads current state');
  await between();assert.equal(await dispatchCollector(worker,options),collected);
  return selectionQueries(prepare).length;
 };
 assert.equal(await evaluations(),1,'nothing due');
 assert.equal(await evaluations(()=>{at+=5;}),1,'the clock advanced but nobody became due');
 assert.equal(await evaluations(()=>{store.renew();}),1,'unrelated local writes');
 assert.equal(await evaluations(()=>ordinaryCollectorTurn(worker)),2,'an ordinary task may record appearances');
 const other=new DatabaseSync(store.filename);t.after(()=>other.close());
 assert.equal(await evaluations(()=>{other.exec("INSERT OR REPLACE INTO meta VALUES ('elsewhere','1')");}),2,'another connection committed');
 store.putSource(2,'outside:state','outside-state',{},stamp);
 assert.equal(await evaluations(()=>store.set('active',2)),2,'the generation changed');store.set('active',1);
 worker.due();await dispatchCollector(worker,options);prepare.mock.resetCalls();
 await dispatchCollector(worker,options);assert.equal(selectionQueries(prepare).length,1,'a selection serves one turn');
 // A due person is selected once, then read; the settled record ends the work.
 store.db.exec("UPDATE outside_contributions SET body=json_set(body,'$.header.role','President of Ukraine') WHERE person='1'");
 assert.equal(await evaluations(()=>{at=now+60_000;},{collected:true}),2,'the retry came due during the turn');
 assert.equal(store.source(1,'wikidata:person:1').work.status,'not-needed');assert.equal(store.source(1,'wikidata:person:1').work.inputs,1);
 settle(store,'1',{nextRead:0});assert.equal(await evaluations(undefined,{collected:true}),1,'a due person');
 assert(store.source(1,'wikidata:person:1').work.nextRead>at);
 assert.equal(await evaluations(()=>{at=now+DAY;}),2,'a new day admits further appearances');
 // A positive selection still expires before a lexically earlier speaker becomes due.
 add(store,'4');store.db.exec("UPDATE outside_contributions SET body=json_set(body,'$.header.role','President of Ukraine') WHERE person='4'");
 settle(store,'1',{nextRead:at+500});settle(store,'2',{nextRead:at+DAY});settle(store,'4',{nextRead:0});
 assert.equal(outsideWikidataSelection(store,at).row.person,'4');
 assert.equal(outsideWikidataSelection(store,at).until,at+500);
 assert.equal(await evaluations(()=>{at+=500;},{collected:true}),2,'earlier retry becoming due invalidates positive selection');
 assert.equal(store.source(1,'wikidata:person:1').work.status,'not-needed','lexically earlier speaker dispatched first');
 assert.equal(store.source(1,'wikidata:person:4').work.nextRead,0,'later speaker remains pending');
});
